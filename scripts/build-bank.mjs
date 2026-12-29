#!/usr/bin/env node
// Fill bank/ with one checked problem per curriculum step, using the logged-in AI CLI.
//   node scripts/build-bank.mjs [--language rust] [--unit rs-01] [--step 0] [--model sonnet] [--provider claude|agy|codex] [--jobs 4] [--force]
//   node scripts/build-bank.mjs --check     run the gate again on every stored problem (no AI)
// Steps that already have a usable file are skipped, so an interrupted run can be started again.
import { readFile } from 'node:fs/promises';
import { createBank, allSteps, unfit } from '../server/bank.mjs';
import { generateProblem, checkProblem } from '../server/problems.mjs';
import { unitContext } from '../server/curriculum.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback) => { const i = args.indexOf(`--${name}`); return i === -1 ? fallback : args[i + 1]; };

const bank = createBank(value('dir', undefined));
const only = { language: value('language', null), unit: value('unit', null), step: value('step', null) };
const steps = allSteps().filter((s) => (!only.language || s.language === only.language) && (!only.unit || s.unit.id === only.unit)
  && (only.step === null || s.index === Number(only.step)));
if (!steps.length) { console.error('no curriculum step matches'); process.exit(2); }

const stored = async (s) => { try { return JSON.parse(await readFile(bank.file(s), 'utf8')); } catch { return null; } };
const name = (s) => `${s.language}/${s.unit.id}-${s.index} (${s.key})`;

async function pool(items, size, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => { for (let it; (it = queue.shift());) await work(it); }));
}

if (flag('check')) {
  let bad = 0;
  const missing = [];
  await pool(steps, Number(value('jobs', 4)), async (s) => {
    const p = await stored(s);
    if (!p) { missing.push(name(s)); return; }
    const reason = unfit(s, p) || await checkProblem(s.language, p.kind, p);
    if (reason) { bad++; console.log(`FAIL ${name(s)}: ${reason.slice(0, 600)}`); } else console.log(`ok   ${name(s)}  ${p.title}`);
  });
  const strays = await bank.strays();
  for (const f of strays) console.log(`STRAY ${f}: matches no curriculum step`);
  console.log(`\n${steps.length - missing.length - bad} ok, ${bad} failed, ${missing.length} missing${missing.length ? `: ${missing.join(', ')}` : ''}`);
  process.exit(bad || strays.length ? 1 : 0);
}

const provider = value('provider', 'claude');
const model = value('model', '');
// One unit at a time per worker, steps in order: each problem is told what the unit already has.
const units = new Map();
for (const s of steps) { const k = `${s.language}/${s.unit.id}`; if (!units.has(k)) units.set(k, []); units.get(k).push(s); }
let made = 0;
let failed = 0;
await pool([...units.values()], Number(value('jobs', 4)), async (unitSteps) => {
  const { language, unit } = unitSteps[0];
  const ctx = unitContext(language, unit.id);
  const have = [];
  for (const s of allSteps().filter((x) => x.language === language && x.unit.id === unit.id)) {
    const p = await stored(s);
    if (p && !unfit(s, p)) have.push({ index: s.index, kind: p.kind, title: p.title, concepts: p.concepts, solved: true, attempts: 1 });
  }
  for (const s of unitSteps) {
    if (!flag('force') && have.some((h) => h.index === s.index)) continue;
    const started = Date.now();
    try {
      const g = await generateProblem({
        provider, model, kind: s.kind, size: s.size, language, difficulty: unit.difficulty, topic: '', note: '',
        recent: have.filter((h) => h.index !== s.index), unit: ctx.unit, earlier: ctx.earlier, first: s.index === 0,
      });
      const { generationTries, ...problem } = g;
      await bank.save(s, problem);
      have.push({ index: s.index, kind: g.kind, title: g.title, concepts: g.concepts, solved: true, attempts: 1 });
      made++;
      console.log(`made ${name(s)} in ${Math.round((Date.now() - started) / 1000)}s, ${generationTries} tr${generationTries === 1 ? 'y' : 'ies'}: ${g.title}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name(s)}: ${String(e.message).slice(0, 500)}`);
    }
  }
});
console.log(`\n${made} made, ${failed} failed`);
process.exit(failed ? 1 : 0);
