import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, unlink, open } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const id = () => randomBytes(10).toString('hex');
export const now = () => new Date().toISOString();
export const digest = (value) =>
  createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest('hex');
export function check(ok, code = 'INVALID_INPUT', status = 400, message = '입력을 확인하세요.') {
  if (!ok) throw Object.assign(new Error(message), { status, code });
}
export function found(obj, code = 'DOCUMENT_MISSING') {
  check(obj, code, 404, '대상을 찾을 수 없습니다.');
  return obj;
}
export function revision(a, b) {
  check(a === b, 'REVISION_CONFLICT', 409, '다른 변경이 있습니다. 최신 상태를 확인하세요.');
}
export function string(s, max) {
  check(typeof s === 'string' && s.trim() && !s.includes('\0'));
  check(s.length <= max, 'DOCUMENT_TOO_LARGE', 413, '허용 길이를 넘었습니다.');
  return s.trim();
}
export function page(items, body, rev, key = 'items', max = 200) {
  const { limit = Math.min(50, max), cursor, ...filter } = body;
  check(Number.isInteger(limit) && limit > 0 && limit <= max);
  const token = digest([rev, filter, limit]).slice(0, 20);
  const [stamp, offset] = cursor ? string(cursor, 80).split('.') : [token, '0'];
  const start = Number(offset);
  check(stamp === token && Number.isSafeInteger(start) && start >= 0, 'CURSOR_STALE', 409, '결과가 변경되었습니다.');
  return {
    revision: rev,
    [key]: items.slice(start, start + limit),
    total: items.length,
    nextCursor: start + limit < items.length ? token + '.' + (start + limit) : null,
  };
}
export const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
export async function write(path, obj) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.' + id() + '.tmp';
  try {
    await writeFile(tmp, Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, path);
        break;
      } catch (e) {
        if (attempt >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        await delay(10 * 2 ** attempt);
      }
    }
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

// Lock only the catalog commit. Index and AI work use separate, long-lived leases.
export async function acquire(path) {
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const file = await open(path, 'wx');
      try {
        await file.writeFile(String(process.pid));
      } finally {
        await file.close();
      }
      return () => unlink(path);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const owner = Number(await readFile(path, 'utf8').catch(() => ''));
      if (owner > 0) {
        try {
          process.kill(owner, 0);
        } catch (err) {
          if (err.code === 'ESRCH' && Number(await readFile(path, 'utf8').catch(() => '')) === owner)
            await unlink(path).catch(() => {});
        }
      }
      await delay(20);
    }
  }
  check(false, 'BUSY', 409, '다른 작업이 진행 중입니다.');
}

export function database(store) {
  const root = join(store.dir, 'tagging');
  const file = join(root, 'catalog.json');
  async function load() {
    try {
      const c = await read(file);
      check(
        c?.schemaVersion === 1 &&
          ['docs', 'runs', 'tasks', 'sources', 'overrides', 'concepts'].every((k) => Array.isArray(c[k])),
        'STORAGE_ERROR',
        500,
      );
      return c;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return {
        schemaVersion: 1,
        revision: 0,
        settings: { revision: 1, autoEnabled: true, dailyCallLimit: 20 },
        docs: [],
        runs: [],
        tasks: [],
        sources: [],
        overrides: [],
        concepts: [],
        pending: [],
        model: false,
      };
    }
  }
  async function update(fn) {
    const release = await acquire(file + '.lock');
    try {
      const c = await load();
      const result = await fn(c);
      c.revision++;
      await write(file, c);
      return result;
    } finally {
      await release();
    }
  }
  const versionPath = (v) => join(root, 'versions', v + '.json');
  return { store, root, load, update, versionPath, version: (v) => read(versionPath(v)) };
}

export function publicProblem(p) {
  const { id, title, language, kind = 'implement', concepts, description, stage } = p;
  return {
    id,
    title,
    language,
    kind,
    concepts,
    description,
    stage,
    stageDescription: kind === 'project' ? p.stages[stage].description : undefined,
  };
}
export const problemDigest = (p) => digest(publicProblem(p));

export function parse(input) {
  const title = string(input.title, 120),
    { format } = input;
  check(['md', 'txt', 'paste'].includes(format), 'UNSUPPORTED_FORMAT', 400, 'Markdown 또는 텍스트를 사용하세요.');
  check(typeof input.text === 'string' && !/[\0\uFFFD]/.test(input.text), 'UNSUPPORTED_ENCODING', 422);
  check(Buffer.byteLength(input.text) <= 1048576, 'DOCUMENT_TOO_LARGE', 413);
  const text = input.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  check(text.trim(), 'EMPTY_CONTENT', 422, '내용이 비어 있습니다.');
  string(text, 200000);
  const md = format !== 'txt';
  const start = md ? text.match(/^---[ \t]*\n(?:[\s\S]*?\n)?---[ \t]*(?:\n|$)/)?.[0].length || 0 : 0;
  const sections = [],
    headings = [];
  let at = start,
    last = start,
    fence = '';
  function section(end) {
    if (text.slice(last, end).trim())
      sections.push({
        id: id(),
        ordinal: sections.length,
        headingPath: headings.length ? headings.filter(Boolean) : ['본문'],
        start: last,
        end,
      });
    last = end;
  }
  for (const line of text.slice(start).split('\n')) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker && !fence) fence = marker[1];
    else if (fence && line.trim().startsWith(fence) && [...line.trim()].every((ch) => ch === fence[0])) fence = '';
    else if (!fence) {
      const h = md && line.match(/^ {0,3}(#{1,6})\s+(.+)/);
      if (h) {
        section(at);
        headings.length = h[1].length - 1;
        headings.push(h[2].trim());
      } else if (!md && !line.trim()) section(at + 1);
    }
    at += line.length + 1;
  }
  section(text.length);
  check(sections.length, 'EMPTY_CONTENT', 422);
  const version = {
    id: id(),
    title,
    format,
    digest: digest(text),
    parserVersion: 1,
    text,
    sections,
    createdAt: now(),
  };
  check(chunks(version, 4000, 250).length <= 100, 'DOCUMENT_TOO_LARGE', 413, '자료를 더 작은 단위로 나눠 주세요.');
  return version;
}
export function chunks(v, size = 800, overlap = 100) {
  const result = [];
  for (const s of v.sections) {
    let start = s.start;
    while (start < s.end) {
      let end = Math.min(start + size, s.end);
      if (end < s.end) {
        const nl = v.text.lastIndexOf('\n', end - 1);
        if (nl > start + size * 0.6) end = nl + 1;
        if (/[\uDC00-\uDFFF]/.test(v.text[end])) end--;
      }
      if (v.text.slice(start, end).trim())
        result.push({
          id: v.id + 'x' + result.length,
          versionId: v.id,
          sectionId: s.id,
          headingPath: s.headingPath,
          start,
          end,
        });
      if (end === s.end) break;
      start = end - overlap;
      if (/[\uDC00-\uDFFF]/.test(v.text[start])) start++;
    }
  }
  return result;
}
