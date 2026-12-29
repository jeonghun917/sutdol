import { join } from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import { check, found, publicProblem, chunks, page, string, id, digest, write, read, acquire } from './base.mjs';
import { profile, install, encoder } from './embedding.mjs';

const norm = (t) => t.normalize('NFKC').toLowerCase();
function terms(text) {
  const tokens = text.normalize('NFKC').match(/C\+\+|C#|::|\/\/|!=|[가-힣]+|[\p{L}\p{N}_]+/giu) || [];
  const out = [];
  for (const t of tokens) {
    out.push(norm(t));
    if (/^[가-힣]{3,}$/.test(t)) for (let j = 0; j < t.length - 1; j++) out.push(t.slice(j, j + 2));
    const parts = t.split(/_+|(?<=[a-z])(?=[A-Z])/);
    if (parts.length > 1) out.push(...parts.filter(Boolean).map(norm));
  }
  return out;
}
export function lexical(v, title = v.title) {
  return chunks(v).map((p) => {
    const tf = new Map();
    const text = v.text.slice(p.start, p.end);
    const words = terms(text);
    for (const [list, w] of [
      [words, 1],
      [terms(p.headingPath.join(' ')), 2],
      [terms(title), 3],
    ]) {
      for (const t of list) tf.set(t, (tf.get(t) || 0) + w);
    }
    return { ...p, tf: Object.fromEntries(tf), length: words.length, text };
  });
}
function rank(rows, q, vectors) {
  const words = [...new Set(terms(q))];
  const avg = rows.reduce((n, r) => n + r.length, 0) / rows.length || 1;
  const df = new Map(words.map((t) => [t, rows.filter((r) => Object.hasOwn(r.tf, t)).length]));
  for (const r of rows) {
    let score = 0;
    for (const [t, count] of df) {
      if (!Object.hasOwn(r.tf, t)) continue;
      const f = r.tf[t];
      score +=
        (Math.log(1 + (rows.length - count + 0.5) / (count + 0.5)) * 2.2 * f) /
        (f + 1.2 * (0.25 + (0.75 * r.length) / avg));
    }
    r.lexical = score;
    r.semantic = -Infinity;
    if (vectors)
      for (const vec of r.parts)
        for (const query of vectors) {
          let dot = 0;
          for (let i = 0; i < 384; i++) dot += vec[i] * query.vector[i];
          r.semantic = Math.max(r.semantic, dot);
        }
    r.score = 0;
    r.matchedBy = [];
  }
  const tie = (a, b) => a.documentId.localeCompare(b.documentId) || a.start - b.start;
  for (const mode of ['lexical', 'semantic']) {
    rows
      .filter((r) => r[mode] > 0)
      .sort((a, b) => b[mode] - a[mode] || tie(a, b))
      .slice(0, 40)
      .forEach((r, i) => {
        r.score += 1 / (61 + i);
        r.matchedBy.push(mode);
      });
  }
  const first = [],
    later = [],
    sections = new Map();
  for (const r of rows
    .filter((r) => r.score)
    .sort((a, b) => b.score - a.score || b.lexical - a.lexical || tie(a, b))) {
    const list = sections.get(r.sectionId) || [];
    if (
      list.some(
        (p) => Math.min(r.end, p.end) - Math.max(r.start, p.start) > 0.5 * Math.min(p.end - p.start, r.end - r.start),
      )
    )
      continue;
    (list.length < 2 ? first : later).push(r);
    list.push(r);
    sections.set(r.sectionId, list);
  }
  return first.concat(later);
}
function excerpt(row, q) {
  const { id: passageId, documentId, versionId, sectionId, title, headingPath, matchedBy, text } = row;
  // Keep offsets in the original UTF-16 text even for case-insensitive code searches.
  let match;
  for (const term of [q, ...terms(q).sort((a, b) => b.length - a.length)]) {
    if (!term) continue;
    match = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu').exec(text);
    if (match) break;
  }
  const i = match?.index ?? 0;
  let start = Math.max(0, i - 60);
  if (/[\uDC00-\uDFFF]/.test(text[start])) start--;
  let end = Math.min(text.length, start + 240);
  if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
  return {
    passageId,
    documentId,
    versionId,
    sectionId,
    title,
    headingPath,
    matchedBy,
    excerpt: text.slice(start, end),
    excerptStart: row.start + start,
    excerptEnd: row.start + end,
    highlights: match ? [{ start: i - start, end: Math.min(end, i + match[0].length) - start }] : [],
  };
}
export async function indexText(db, v) {
  const rows = lexical(v);
  await write(
    join(db.root, 'search', v.id, 'terms.json'),
    rows.map(({ text, ...rest }) => rest),
  );
  return {
    versionId: v.id,
    generation: id(),
    lexical: 'ready',
    vector: 'absent',
    processed: 0,
    total: rows.length,
    cleanupPending: false,
  };
}
export const active = (t) => ['queued', 'running', 'pausing'].includes(t.status);
export function queueIndex(c, kind, docs, requestId = id(), parts = 'vector') {
  const task = {
    id: id(),
    requestId,
    kind,
    parts,
    documentIds: docs.map((d) => d.id),
    status: 'queued',
    unit: kind === 'install' ? 'bytes' : 'passages',
    processed: 0,
    total: kind === 'install' ? profile.bytes : docs.reduce((n, d) => n + d.index.total, 0),
    errorCode: null,
  };
  c.tasks.unshift(task);
  return task;
}
export function searchService(db) {
  const dir = join(db.root, 'models', profile.profileId);
  const engine = encoder(dir);
  let busy = false,
    closed = false,
    controller;
  const root = (v) => join(db.root, 'search', v);
  const vectorPath = (v, g) => join(root(v), g + '.f32');
  async function rowsFor(d) {
    const v = await db.version(d.currentVersionId);
    let list;
    try {
      list = await read(join(root(v.id), 'terms.json'));
    } catch {
      return lexical(v, d.title).map((p) => ({ ...p, title: d.title, documentId: d.id }));
    }
    return list.map((p) => ({ ...p, text: v.text.slice(p.start, p.end), title: d.title, documentId: d.id }));
  }
  async function search(c, b, internal = false) {
    check((b.query != null) !== (b.problemId != null));
    check(['auto', 'keyword'].includes(b.mode ?? 'auto'));
    let q;
    if (b.problemId != null) {
      const p = publicProblem(await db.store.get(string(b.problemId, 40)));
      q = [p.title, ...p.concepts, p.description, p.stageDescription].join(' ');
    } else q = string(b.query, 500);
    const ids = b.documentIds ?? c.docs.map((d) => d.id);
    check(Array.isArray(ids) && (!b.documentIds || ids.length <= 50) && new Set(ids).size === ids.length);
    const docs = ids.map((i) => found(c.docs.find((d) => d.id === i)));
    // A title change affects lexical ranking without replacing the vector file.
    // Only an unrestricted search should be invalidated by unrelated new documents.
    const generation = (state) => {
      const selected = b.documentIds == null ? state.docs : state.docs.filter((d) => ids.includes(d.id));
      return digest([q, state.model, selected.map((d) => [
        d.id, d.currentVersionId, d.title, d.index.generation, d.index.vector,
      ])]);
    };
    const stamp = generation(c);
    const assertCurrent = async () =>
      check(stamp === generation(await db.load()), 'VERSION_CHANGED', 409, '검색 자료가 변경되었습니다.');
    const rows = [];
    let fallbackCode = null,
      queries = null;
    const auto = docs.length && b.mode !== 'keyword';
    if (auto && !c.model) fallbackCode = 'MODEL_ABSENT';
    else if (auto && docs.some((d) => d.index.vector !== 'ready'))
      fallbackCode = docs.some((d) => d.index.vector === 'failed') ? 'VECTOR_ERROR' : 'VECTOR_PENDING';
    for (const d of docs) {
      const list = await rowsFor(d).catch(async (err) => {
        // A concurrent replacement or deletion can already have removed the old version.
        if (err.code === 'ENOENT') await assertCurrent();
        throw err;
      });
      if (auto && !fallbackCode)
        try {
          const data = await readFile(vectorPath(d.currentVersionId, d.index.generation));
          check(d.index.profileId === profile.profileId && digest(data) === d.index.checksum);
          const floats = new Float32Array(data.buffer, data.byteOffset, data.length / 4);
          let offset = 0;
          for (const [i, r] of list.entries()) {
            r.parts = Array.from({ length: d.index.counts[i] }, () => floats.subarray(offset, (offset += 384)));
          }
          check(offset === floats.length);
        } catch {
          fallbackCode = 'VECTOR_ERROR';
        }
      rows.push(...list);
    }
    if (auto && !fallbackCode)
      try {
        queries = await engine.embed(q, true);
      } catch {
        fallbackCode = 'VECTOR_ERROR';
      }
    const results = rank(rows, q, queries);
    await assertCurrent();
    if (internal) return results.slice(0, 12).map((r) => excerpt(r, q));
    const slice = page(results, { limit: 10, ...b }, stamp, 'results', 20);
    return {
      ...slice,
      results: slice.results.map((r) => excerpt(r, q)),
      usedMode: queries ? 'hybrid' : 'keyword',
      fallbackCode,
      partial: false,
      pendingDocumentIds: [],
    };
  }
  async function execute(task) {
    const signal = (controller = new AbortController()).signal;
    const update = (fn) =>
      db.update((c) => {
        const t = c.tasks.find((t) => t.id === task.id);
        check(t && active(t) && !signal.aborted, 'CANCELLED', 409);
        return fn(c, t);
      });
    await update((_, t) => {
      t.status = 'running';
    });
    if (task.kind === 'remove') {
      await engine.close();
      await update((c) => {
        c.model = false;
        for (const d of c.docs) {
          d.index.vector = 'absent';
          d.index.processed = 0;
        }
      });
      for (const d of (await db.load()).docs)
        await rm(vectorPath(d.currentVersionId, d.index.generation), { force: true });
      await rm(dir, { recursive: true, force: true });
    } else if (task.kind === 'install') {
      await install(
        dir,
        (n) =>
          update((_, t) => {
            t.processed = n;
          }),
        signal,
      );
      await engine.embed('검색', true);
      await update((c) => {
        c.model = true;
        if (c.docs.length) queueIndex(c, 'index', c.docs);
      });
    } else {
      let processed = 0;
      for (const docId of task.documentIds) {
        const doc = (await db.load()).docs.find((d) => d.id === docId);
        if (!doc) continue;
        const vid = doc.currentVersionId;
        const v = await db.version(vid);
        if (task.parts !== 'vector') await indexText(db, { ...v, title: doc.title });
        const list = await rowsFor(doc);
        if (task.parts === 'lexical') {
          processed += list.length;
          continue;
        }
        const counts = [],
          data = [],
          generation = id();
        for (const r of list) {
          if (signal.aborted) throw new Error('cancelled');
          // Decorative runs can dominate a small embedding. Keep the original for BM25 and citations.
          const passage = r.text.replace(/(\p{Extended_Pictographic})\1{7,}/gu, '$1$1');
          const vectors = await engine.embed(r.headingPath.join(' / ') + '\n' + passage);
          counts.push(vectors.length);
          for (const { vector } of vectors) data.push(Buffer.from(vector.buffer));
          processed++;
          if (processed % 8 === 0)
            await update((_, t) => {
              t.processed = processed;
            });
        }
        const buffer = Buffer.concat(data);
        const output = vectorPath(vid, generation);
        await write(output, buffer);
        try {
          await update((c, t) => {
            const d = c.docs.find((d) => d.id === docId);
            check(d?.currentVersionId === vid && c.model, 'VERSION_CHANGED', 409);
            Object.assign(d.index, {
              generation,
              profileId: profile.profileId,
              vector: 'ready',
              counts,
              checksum: digest(buffer),
              processed: list.length,
            });
            t.processed = processed;
          });
        } catch (e) {
          await rm(output, { force: true });
          throw e;
        }
        await rm(vectorPath(vid, doc.index.generation), { force: true });
      }
    }
    await update((_, t) => {
      t.status = 'done';
      t.processed = t.total;
    });
  }
  async function tick() {
    if (closed || busy) return;
    busy = true;
    try {
      if (!(await db.load()).tasks.some(active)) return;
      const release = await acquire(join(db.root, 'index.lock'));
      try {
        while (!closed) {
          const t = (await db.load()).tasks.filter(active).at(-1);
          if (!t) break;
          try {
            await execute(t);
          } catch (e) {
            if (closed) break;
            await db.update((c) => {
              const task = c.tasks.find((a) => a.id === t.id);
              if (!task || !active(task)) return;
              task.status = 'failed';
              task.errorCode = String(e.code || '').startsWith('MODEL_') ? e.code : 'MODEL_RUNTIME';
              if (t.kind === 'index')
                for (const d of c.docs)
                  if (t.documentIds.includes(d.id) && d.index.vector !== 'ready') d.index.vector = 'failed';
            });
          }
        }
      } finally {
        await release();
      }
    } catch (e) {
      if (e.code !== 'BUSY') console.warn('Index queue unavailable');
    } finally {
      busy = false;
    }
  }
  async function route(path, b) {
    const c = await db.load();
    if (path === 'search') return search(c, b);
    if (path === 'search/status') {
      const task = c.tasks.find((t) => active(t) && t.kind !== 'index');
      return {
        model: {
          ...profile,
          state: task
            ? task.kind === 'install'
              ? 'installing'
              : 'removing'
            : c.model
              ? 'ready'
              : c.tasks.find((t) => t.kind === 'install')?.status === 'failed'
                ? 'failed'
                : 'absent',
        },
        documents: c.docs.map((d) => {
          const { counts, checksum, ...index } = d.index;
          return { documentId: d.id, ...index };
        }),
        activeTaskIds: c.tasks.filter(active).map((t) => t.id),
      };
    }
    const [, action, key, sub] = path.split('/');
    if (action === 'tasks') {
      const t = found(
        c.tasks.find((t) => t.id === key),
        'TASK_MISSING',
      );
      if (!sub) return t;
      return db.update((cc) => {
        const task = cc.tasks.find((a) => a.id === key);
        check(active(task), 'BUSY', 409);
        task.status = 'cancelled';
        if (t.status === 'running') controller?.abort();
        return task;
      });
    }
    const result = await db.update((cc) => {
      const requestId = string(b.requestId, 100);
      const old = cc.tasks.find((t) => t.requestId === requestId);
      if (old) {
        check(old.digest === digest(b), 'REVISION_CONFLICT', 409);
        return old;
      }
      const model = action === 'model';
      if (model) {
        check(b.profileId === profile.profileId && ['install', 'remove'].includes(b.action));
        check(!cc.tasks.some(active) && cc.model === (b.action === 'remove'), 'BUSY', 409);
      } else {
        check(
          ['both', 'vector', 'lexical'].includes(b.parts) &&
            Array.isArray(b.documentIds) &&
            b.documentIds.length > 0 &&
            b.documentIds.length <= 50,
        );
        check(cc.model || b.parts === 'lexical', 'MODEL_REQUIRED', 409);
      }
      const task = queueIndex(
        cc,
        model ? b.action : 'index',
        model ? [] : b.documentIds.map((i) => found(cc.docs.find((d) => d.id === i))),
        requestId,
        b.parts,
      );
      task.digest = digest(b);
      return task;
    });
    void tick();
    return { taskId: result.id, status: result.status };
  }
  return {
    route,
    search,
    tick,
    close() {
      closed = true;
      controller?.abort();
      return engine.close();
    },
  };
}
