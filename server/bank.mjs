// Problems made ahead of time for the curriculum, shipped with the app: bank/<language>/<unit>-<step>.json.
// Each one passed the same gate as a freshly generated problem when it was built (scripts/build-bank.mjs);
// opening a curriculum step that has one needs no AI and no waiting.
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { TRACKS, STEPS } from './curriculum.mjs';
import { problemShape } from './problems.mjs';

export const BANK_DIR = fileURLToPath(new URL('../bank/', import.meta.url));
export const bankKey = (language, unit, step) => `${language}/${unit}-${step}`;

/** Every step of every track: { language, unit, index, step (key), kind, size }. */
export const allSteps = () => Object.entries(TRACKS).flatMap(([language, units]) =>
  units.flatMap((unit) => unit.steps.map((key, index) => ({ language, unit, index, key, ...STEPS[key] }))));

/** Why a stored object cannot serve this step, or null. */
export function unfit(step, p) {
  if (!p || typeof p !== 'object') return 'not an object';
  if (p.kind !== step.kind) return `kind is "${p.kind}", the step needs "${step.kind}"`;
  const shape = problemShape(p.kind, p);
  if (shape) return shape;
  if (!Array.isArray(p.concepts) || !Array.isArray(p.hints)) return 'concepts and hints must be arrays';
  return null;
}

export function createBank(dir = BANK_DIR) {
  const file = (s) => join(dir, s.language, `${s.unit.id}-${s.index}.json`);
  let loaded = null;

  /** key → problem, for the steps that have a usable file. Read once. */
  async function all() {
    if (loaded) return loaded;
    const map = new Map();
    for (const s of allSteps()) {
      let p;
      try { p = JSON.parse(await readFile(file(s), 'utf8')); } catch { continue; }
      if (!unfit(s, p)) map.set(bankKey(s.language, s.unit.id, s.index), p);
    }
    loaded = map;
    return map;
  }

  return {
    dir, file,
    keys: async () => new Set((await all()).keys()),
    get: async (language, unitId, step) => (await all()).get(bankKey(language, unitId, step)) || null,
    /** Files in the bank directory that belong to no step (a renamed unit, a typo). */
    async strays() {
      const known = new Set(allSteps().map((s) => `${s.language}/${s.unit.id}-${s.index}.json`));
      const out = [];
      for (const language of Object.keys(TRACKS)) {
        let names = [];
        try { names = await readdir(join(dir, language)); } catch { /* no directory yet */ }
        for (const n of names) if (!known.has(`${language}/${n}`)) out.push(`${language}/${n}`);
      }
      return out;
    },
    async save(s, problem) {
      await mkdir(join(dir, s.language), { recursive: true });
      await writeFile(file(s), JSON.stringify(problem, null, 2) + '\n');
      loaded = null;
    },
  };
}
