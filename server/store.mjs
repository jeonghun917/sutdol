// Problems, drafts and attempts as JSON files under the data directory (default ~/.sutdol, see defaultDataDir).
import { mkdir, readFile, writeFile, rename, readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const ID_RE = /^[a-z0-9]{6,40}$/;

const there = (path) => stat(path).then(() => true, () => false);

/**
 * Where the data lives: SUTDOL_DATA, else ~/.sutdol. The app was called code-dojo before:
 * data left in ~/.code-dojo is moved over once, and if it cannot be moved it is used where it is,
 * so a rename of the app never looks like lost work.
 */
export async function defaultDataDir({ home = homedir(), env = process.env, log = console.error, move = rename } = {}) {
  if (env.SUTDOL_DATA) return env.SUTDOL_DATA;
  const dir = join(home, '.sutdol');
  const old = join(home, '.code-dojo');
  if (await there(dir) || !(await there(old))) return dir;
  try {
    await move(old, dir);
    log(`이전 데이터 폴더 ${old} 를 ${dir} 로 옮겼습니다.`);
    return dir;
  } catch (e) {
    log(`이전 데이터 폴더 ${old} 를 ${dir} 로 옮기지 못해 그대로 씁니다 (${e.code || e.message}).`);
    return old;
  }
}

export function createStore(dir) {
  const problemsDir = join(dir, 'problems');
  const notesDir = join(dir, 'notes');
  const ready = mkdir(problemsDir, { recursive: true });
  const file = (id) => {
    if (!ID_RE.test(id)) throw Object.assign(new Error('잘못된 문제 ID'), { status: 400 });
    return join(problemsDir, `${id}.json`);
  };
  const writeJson = async (path, value) => {
    const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(value, null, 2));
    await rename(tmp, path);
  };
  // Writes to one problem are serialised: an autosave must not overwrite an attempt being recorded.
  const queues = new Map();
  const locked = (id, fn) => {
    const next = (queues.get(id) || Promise.resolve()).then(fn, fn);
    queues.set(id, next.catch(() => {}));
    return next;
  };

  const get = async (id) => {
    await ready;
    try {
      return JSON.parse(await readFile(file(id), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') throw Object.assign(new Error('문제를 찾을 수 없습니다.'), { status: 404 });
      throw e;
    }
  };

  const noteFile = (id) => {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw Object.assign(new Error('잘못된 노트 ID'), { status: 400 });
    return join(notesDir, id + '.json');
  };
  async function getNote(id) {
    try { return JSON.parse(await readFile(noteFile(id), 'utf8')); }
    catch (e) {
      if (e.code === 'ENOENT') throw Object.assign(new Error('노트를 찾을 수 없습니다.'), { status: 404 });
      throw e;
    }
  }

  return {
    dir,
    newId: () => Date.now().toString(36) + randomBytes(3).toString('hex'),
    get,
    getNote,
    async listNotes() {
      const files = await readdir(notesDir).catch(e => {
        if (e.code === 'ENOENT') return [];
        throw e;
      });
      const notes = [];
      for (const file of files) {
        if (!/^[a-z0-9]{6,40}\.json$/.test(file)) continue;
        try { notes.push(await getNote(file.slice(0, -5))); }
        catch (e) { if (e.status !== 404 && !(e instanceof SyntaxError)) throw e; }
      }
      return notes.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async createNote(note) {
      await mkdir(notesDir, { recursive: true });
      await writeJson(noteFile(note.id), note);
      return note;
    },
    changeNote(id, revision, edit) {
      return locked('note:' + id, async () => {
        const note = await getNote(id);
        if (note.revision !== revision) throw Object.assign(new Error('다른 곳에서 수정한 노트입니다. 최신본을 확인해 주세요.'), {status:409});
        if (!edit) {
          await rm(noteFile(id));
          return { ok: true };
        }
        Object.assign(note, edit(note), {revision: revision + 1, updatedAt: new Date().toISOString()});
        await writeJson(noteFile(id), note);
        return note;
      });
    },
    async create(problem) {
      await ready;
      await writeJson(file(problem.id), problem);
      return problem;
    },
    /** Read, change and write one problem atomically. `fn` mutates the record and may return a value. */
    update(id, fn) {
      return locked(id, async () => {
        const p = await get(id);
        const result = await fn(p);
        await writeJson(file(id), p);
        return result === undefined ? p : result;
      });
    },
    async list() {
      await ready;
      const names = (await readdir(problemsDir)).filter((n) => n.endsWith('.json'));
      const all = [];
      for (const n of names) {
        try { all.push(JSON.parse(await readFile(join(problemsDir, n), 'utf8'))); } catch { /* skip a damaged file */ }
      }
      return all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    },
    remove: (id) => locked(id, () => rm(file(id), { force: true })),
    async settings() {
      await ready;
      try { return JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')); } catch { return {}; }
    },
    async saveSettings(s) {
      await ready;
      await writeJson(join(dir, 'settings.json'), s);
      return s;
    },
  };
}
