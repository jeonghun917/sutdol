import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { database, check, revision, found, id, now, parse, write, string, page } from './base.mjs';
import { active, queueIndex, searchService, indexText } from './search.mjs';
import { runService } from './runs.mjs';
import { byDocument, byConcept, views, impacts, dropVersions, sourceView } from './tags.mjs';

function docView(d, c, rows) {
  const { index, pending, ...doc } = d;
  const conceptCount = new Set(c.sources.filter((s) => s.documentId === d.id).map((s) => s.conceptId)).size;
  const problemCount = rows.filter((p) =>
    p.details.some((t) => t.decision === 'applied' && t.evidence.some((e) => e.source.documentId === d.id)),
  ).length;
  const analyzing = c.runs.some((r) => active(r) && r.documents.some((x) => x.id === d.id));
  return { ...doc, status: analyzing && !d.pendingVersionId ? 'analyzing' : d.status, conceptCount, problemCount };
}
function matches(rows, b) {
  const { problemIds, states = [], conceptIds = [], match = 'all', documentId } = b;
  check(
    Array.isArray(states) && Array.isArray(conceptIds) && conceptIds.length <= 20 && ['any', 'all'].includes(match),
  );
  if (problemIds != null) check(Array.isArray(problemIds) && problemIds.length <= 500);
  return rows
    .filter((row) => {
      if ((problemIds && !problemIds.includes(row.problemId)) || (states.length && !states.includes(row.state)))
        return false;
      const ids = row.details
        .filter(
          (t) =>
            t.decision === 'applied' && (!documentId || t.evidence.some((e) => e.source.documentId === documentId)),
        )
        .map((t) => t.conceptId);
      if (documentId && !ids.length) return false;
      return !conceptIds.length || conceptIds[match === 'all' ? 'every' : 'some']((i) => ids.includes(i));
    })
    .map(({ details, ...summary }) => summary);
}
export function tagging(store, options = {}) {
  const db = database(store);
  const search = searchService(db);
  const runs = runService(db, search, options.invoke);
  async function cleanup() {
    const c = await db.load();
    if (!c.cleanup?.length) return;
    for (const v of c.cleanup) {
      check(/^[a-z0-9]{6,40}$/.test(v));
      await rm(db.versionPath(v), { force: true });
      await rm(join(db.root, 'search', v), { force: true, recursive: true });
    }
    await db.update((s) => {
      s.cleanup = s.cleanup.filter((v) => !c.cleanup.includes(v));
    });
  }
  async function wake() {
    try {
      const c = await db.load();
      if (c.cleanup?.length) await cleanup();
      if (c.tasks.some(active)) void search.tick();
      if (c.runs.some(active) || c.pending.length || c.runs.some((r) => r.automatic && r.status === 'paused'))
        void runs.tick();
    } catch {
      console.warn('Tagging data unavailable');
    }
  }
  const timer = setInterval(wake, 3000);
  timer.unref();
  void wake();

  async function handle(method, path, b) {
    const [area, key, op, ref, , sid] = path.split('/');
    if (area === 'runs') return runs.route(path, b, method);
    if (area === 'search') return search.route(path, b);
    const problems = await store.list();
    if (area === 'preview' || (area === 'documents' && (method === 'POST' || op === 'content'))) {
      const v = parse(b);
      const dup = (c) => c.docs.find((d) => d.digest === v.digest || d.pending?.digest === v.digest);
      if (area === 'preview') {
        return {
          title: v.title,
          format: v.format,
          charCount: v.text.length,
          sections: v.sections.slice(0, 3),
          duplicateId: dup(await db.load())?.id ?? null,
          warnings: [],
          existingProblems: problems.length,
          callCeiling: 100,
        };
      }
      const result = await db.update(async (c) => {
        const existing = dup(c),
          d = key ? byDocument(c, key) : null;
        if (d) revision(d.revision, b.revision);
        if (existing) {
          check(!d || d === existing, 'DUPLICATE_TARGET', 409);
          return { [d ? 'changed' : 'created']: false, document: docView(existing, c, views(c, problems)) };
        }
        check(
          !d || !c.runs.some((r) => (active(r) || r.status === 'paused') && r.documents.some((x) => x.id === key)),
          'RUN_ACTIVE',
          409,
        );
        const docId = key || id();
        Object.assign(v, { documentId: docId, number: (d?.number || 0) + 1 });
        await write(db.versionPath(v.id), v);
        const meta = {
          title: v.title,
          format: v.format,
          digest: v.digest,
          number: v.number,
          sectionCount: v.sections.length,
          index: await indexText(db, v),
        };
        const doc = d || {
          id: docId,
          createdAt: now(),
          revision: 0,
          autoNew: false,
          provider: null,
          model: null,
          status: 'stored',
        };
        if (d?.pendingVersionId) (c.cleanup ??= []).push(d.pendingVersionId);
        if (d?.provider) {
          doc.pending = meta;
          doc.pendingVersionId = v.id;
        } else {
          if (d) (c.cleanup ??= []).push(d.currentVersionId);
          Object.assign(doc, meta, { currentVersionId: v.id, pendingVersionId: null });
          if (c.model) queueIndex(c, 'index', [doc]);
        }
        doc.updatedAt = now();
        doc.revision++;
        if (!d) c.docs.unshift(doc);
        return { [d ? 'changed' : 'created']: true, document: docView(doc, c, views(c, problems)) };
      });
      void wake();
      return result;
    }
    if (method === 'PUT' || method === 'DELETE') {
      const result = await db.update(async (c) => {
        if (area === 'settings') {
          revision(c.settings.revision, b.revision);
          check(
            typeof b.autoEnabled === 'boolean' &&
              Number.isInteger(b.dailyCallLimit) &&
              b.dailyCallLimit >= 1 &&
              b.dailyCallLimit <= 200,
          );
          if (!b.autoEnabled) c.pending = [];
          return (c.settings = {
            revision: b.revision + 1,
            autoEnabled: b.autoEnabled,
            dailyCallLimit: b.dailyCallLimit,
          });
        }
        if (area === 'problems') {
          found(
            problems.find((p) => p.id === key),
            'PROBLEM_MISSING',
          );
          const a = byConcept(c, ref);
          check(['auto', 'pin', 'exclude'].includes(b.action));
          check(b.action !== 'pin' || ['application', 'core'].includes(b.role));
          const previous = c.overrides.find((o) => o.problemId === key && o.conceptId === ref);
          revision(previous?.revision || 0, b.revision);
          const o = {
            problemId: key,
            conceptId: ref,
            revision: b.revision + 1,
            action: b.action,
            label: a.label,
            updatedAt: now(),
          };
          if (b.action === 'pin') o.role = b.role;
          if (previous) Object.assign(previous, o);
          else c.overrides.push(o);
          for (const d of c.docs)
            if (c.sources.some((s) => s.documentId === d.id && s.conceptId === ref)) d.revision++;
          return {
            ...o,
            effective: views(c, problems)
              .find((p) => p.problemId === key)
              .tags.some((t) => t.conceptId === ref),
          };
        }
        const d = byDocument(c, key);
        revision(d.revision, b.revision);
        if (op === 'options') {
          check(typeof b.autoNew === 'boolean' && (!b.autoNew || !!d.provider));
          const title = string(b.title, 120);
          if (d.title !== title) {
            await indexText(db, { ...(await db.version(d.currentVersionId)), title });
            d.index.generationTitle = title;
          }
          d.title = title;
          d.autoNew = b.autoNew;
          // A later choice in the document menu takes precedence over the run dialog.
          for (const run of c.runs) {
            if (!run.work || !run.documents.some((ref) => ref.id === d.id)) continue;
            const keep = (run.work.keepOptions ??= []);
            if (!keep.includes(d.id)) keep.push(d.id);
          }
          d.updatedAt = now();
          d.revision++;
          if (!d.autoNew) c.pending = c.pending.filter((p) => p.doc !== d.id);
          else {
            const settings = await store.settings();
            if (settings.provider) {
              check(
                settings.provider !== 'codex',
                'TOOLS_NOT_ISOLATED',
                409,
                '자료 분석에는 도구가 차단된 AI를 선택하세요.',
              );
              d.provider = settings.provider;
              d.model = settings.models?.[settings.provider] || '';
            }
          }
          return docView(d, c, views(c, problems));
        }
        const result = impacts(d, views(c, problems), c);
        const versions = [d.currentVersionId, d.pendingVersionId].filter(Boolean);
        dropVersions(c, versions);
        c.pending = c.pending.filter((p) => p.doc !== key);
        c.docs = c.docs.filter((x) => x.id !== key);
        (c.cleanup ??= []).push(...versions);
        return { ok: true, ...result };
      });
      if (method === 'DELETE')
        await cleanup().catch(() => {
          result.cleanupPending = true;
        });
      return result;
    }
    const c = await db.load();
    const rows = views(c, problems);
    if (area === 'documents') {
      if (!key)
        return {
          documents: c.docs.map((d) => docView(d, c, rows)),
          settings: c.settings,
          activeRunIds: c.runs.filter(active).map((r) => r.id),
        };
      const d = byDocument(c, key);
      if (op === 'impact') return impacts(d, rows, c);
      if (op === 'versions') {
        check(
          ref === d.currentVersionId || ref === d.pendingVersionId,
          'VERSION_CHANGED',
          409,
          '자료가 교체되었습니다.',
        );
        const version = await db.version(ref);
        const s = found(
          version.sections.find((x) => x.id === sid),
          'SECTION_MISSING',
        );
        return { ...s, versionId: ref, text: version.text.slice(s.start, s.end) };
      }
      const result = { ...docView(d, c, rows), sections: (await db.version(d.currentVersionId)).sections };
      if (d.pendingVersionId) result.pendingSections = (await db.version(d.pendingVersionId)).sections;
      return result;
    }
    if (area === 'concepts') {
      const detail = (a) => {
        const sources = c.sources.filter((s) => s.conceptId === a.id).map(sourceView);
        return {
          ...a,
          sources,
          sourceCount: sources.length,
          problemCount: rows.filter((p) => p.tags.some((t) => t.conceptId === a.id)).length,
        };
      };
      if (method === 'GET') return detail(byConcept(c, key));
      const q = String(b.q || '')
        .normalize('NFKC')
        .toLowerCase();
      const items = c.concepts
        .filter(
          (a) =>
            a.status === 'active' &&
            (!b.scope || a.scope === b.scope) &&
            [a.label, ...a.aliases].some((t) => t.normalize('NFKC').toLowerCase().includes(q)),
        )
        .map(detail)
        .filter((a) => !b.documentId || a.sources.some((s) => s.documentId === b.documentId))
        .map(({ sources, ...a }) => a)
        .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
      return page(items, b, c.revision);
    }
    if (method === 'GET')
      return found(
        rows.find((p) => p.problemId === key),
        'PROBLEM_MISSING',
      );
    return page(matches(rows, b), b, c.revision);
  }
  const routes = [];
  for (const [method, paths] of Object.entries({
    GET: [
      'documents',
      'documents/:id',
      'documents/:id/impact',
      'documents/:id/versions/:id/sections/:id',
      'concepts/:id',
      'problems/:id',
      'runs',
      'runs/:id',
      'search/status',
      'search/tasks/:id',
    ],
    POST: [
      'preview',
      'documents',
      'concepts/query',
      'problems/query',
      'runs',
      'runs/:id/(?:items|pause|resume|cancel|retry|revert)',
      'search',
      'search/index',
      'search/model',
      'search/tasks/:id/cancel',
    ],
    PUT: ['settings', 'documents/:id/content', 'documents/:id/options', 'problems/:id/concepts/:id'],
    DELETE: ['documents/:id'],
  })) {
    for (const path of paths)
      routes.push([
        method,
        new RegExp('^/api/tagging/(' + path.replaceAll(':id', '[a-z0-9]{6,40}') + ')$'),
        async ([, p], b) => {
          try {
            return await handle(method, p, b);
          } catch (e) {
            if (e.status) throw e;
            check(false, 'STORAGE_ERROR', 500, '자료 처리에 실패했습니다.');
          }
        },
      ]);
  }
  return {
    routes,
    notify: runs.notify,
    async forget(problemId) {
      if (!(await db.load()).docs.length) return;
      await db.update((c) => {
        c.pending = c.pending.filter((x) => x.id !== problemId);
        c.overrides = c.overrides.filter((x) => x.problemId !== problemId);
        for (const run of c.runs) {
          if (run.rows) run.rows = run.rows.filter((x) => x.problemId !== problemId);
          if (run.work) run.work.rows = run.work.rows.filter((x) => x.problemId !== problemId);
        }
      });
    },
    close() {
      clearInterval(timer);
      runs.close();
      return search.close();
    },
  };
}
