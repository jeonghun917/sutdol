// HTTP server: static UI + JSON API. Listens on 127.0.0.1 only.
// This server runs code on the machine, so every /api call must come from our own page:
// the Host header must be loopback (stops DNS rebinding) and the request must carry the
// per-launch token that only our index.html is given (stops other sites' cross-origin requests).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname, join, resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore, defaultDataDir } from './store.mjs';
import { runTests, toolchains, LANGUAGES } from './runner.mjs';
import { providerStatus, ask, PROVIDERS, createAuthManager } from './providers.mjs';
import { caught, generateProblem, reviewPrompt, askPrompt, isAskSource, isKind, stageGroups, DIFFICULTIES, SIZES, KIND_LABELS, PROJECT_STAGES } from './problems.mjs';
import { STEPS, unitContext, curriculumView } from './curriculum.mjs';
import { createBank, bankKey } from './bank.mjs';
import { homeView } from './home.mjs';
import { linkedPractice } from './linked.mjs';
import { tagging } from './tagging/index.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
const MONACO = join(ROOT, 'node_modules', 'monaco-editor', 'min', 'vs');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.map': 'application/json',
};
const BODY_LIMIT = 2 * 1024 * 1024;
const SELECTION_LIMIT = 2000;
const HISTORY_TURNS = 4;
const CODE_LIMIT = 200_000;

const httpError = (status, message) => Object.assign(new Error(message), { status });

const kindOf = (p) => p.kind || 'implement';

/**
 * What the browser may see. Never the reference solution, the hidden tests, or which claims are
 * false, until the learner has solved the problem or asked for the answer.
 */
export function publicView(p) {
  const kind = kindOf(p);
  const revealed = !!(p.solved || p.solutionViewed);
  const base = {
    id: p.id, createdAt: p.createdAt, kind, language: p.language, difficulty: p.difficulty, size: p.size || 'normal',
    topic: p.topic, unit: p.unit ?? null, step: p.step ?? null, provider: p.provider,
    title: p.title, description: p.description, concepts: p.concepts, monaco: LANGUAGES[p.language].monaco,
    hints: p.hints.slice(0, p.hintsShown), hintCount: p.hints.length,
    solved: p.solved, solutionViewed: p.solutionViewed, revealed, attempts: p.attempts, chat: p.chat,
  };
  if (kind === 'project') {
    // One stage at a time: its text, tests and hints. Later stages show their titles only;
    // a stage's reference appears only when the learner asked for it at that stage.
    const st = p.stages[p.stage];
    const shown = p.solutionStage === p.stage;
    return {
      ...base, hints: st.hints.slice(0, p.hintsShown), hintCount: st.hints.length, solutionViewed: shown, revealed: !!(p.solved || shown),
      file: LANGUAGES[p.language].file, starter_code: p.stageStart[p.stage], public_tests: st.public_tests, code: p.code,
      stage: p.stage, stages: p.stages.map((s, i) => (i <= p.stage ? { title: s.title, description: s.description } : { title: s.title })),
      solution: shown ? st.reference_solution : undefined,
    };
  }
  if (kind === 'audit') {
    return {
      ...base, before_code: p.before_code, after_code: p.after_code, report: p.report,
      claims: p.claims.map((c, i) => (revealed ? { text: c.text, holds: c.holds, why: c.why, evidence: p.evidence?.[i] || [] } : { text: c.text })),
      verdicts: p.verdicts, notes: p.notes,
      solution: revealed ? p.correct_code : undefined,
    };
  }
  if (kind === 'pin') {
    // The learner's file is the tests; the read-only tab holds the code they are about. The altered
    // versions stay out until it is solved or the answer is asked for: seeing one is seeing the test to write.
    const rust = p.language === 'rust';
    return {
      ...base, file: rust ? 'my_tests.rs' : 'test_mine.py', readonly_file: LANGUAGES[p.language].file,
      starter_code: p.starter_code, public_tests: p.subject_code, code: p.code, mutantCount: p.mutants.length,
      solution: p.solutionViewed ? p.reference_solution : undefined,
      bug_summary: revealed ? p.mutants.map((m, i) => `### 변형 ${i + 1} — ${m.clue}\n\n\`\`\`${LANGUAGES[p.language].monaco}\n${m.code.trimEnd()}\n\`\`\``).join('\n\n') : undefined,
    };
  }
  return {
    ...base, file: LANGUAGES[p.language].file, starter_code: p.starter_code, public_tests: p.public_tests, code: p.code,
    solution: p.solutionViewed ? p.reference_solution : undefined,
    bug_summary: (kind === 'fix' || kind === 'extend') && revealed ? p.bug_summary : undefined,
  };
}

/** A project as the tutor should see it: the stage in question, as if it were one exercise. */
function forTutor(p, stage = p.stage) {
  if (kindOf(p) !== 'project') return { ...p, kind: kindOf(p) };
  const st = p.stages[stage];
  return {
    ...p, kind: 'implement', title: `${p.title} — stage ${stage + 1} of ${p.stages.length}: ${st.title}`,
    description: `${p.description}\n\n(A project built in stages in one file. The learner is at stage ${stage + 1}; functions of later stages are stubs on purpose and are not their concern yet.)\n\n## This stage\n${st.description}`,
    reference_solution: st.reference_solution,
  };
}

/**
 * The learner's tests against the code (all must pass), then against each altered version (each must
 * make one fail). An altered version is one row: caught, or still standing with the area its gap is in.
 */
async function gradePin(p, tests) {
  const own = await runTests(p.language, p.subject_code, { mine: tests });
  if (!own.ok) return own; // tests that fail on the code as it is prove nothing about a changed one
  const runs = await caught(p.language, tests, p.mutants);
  const rows = runs.map((r, i) => (r.ok
    ? { name: `변형 ${i + 1}`, group: 'mutants', status: 'fail', message: `이 변형에서도 테스트가 모두 통과했습니다. 빠진 곳: ${p.mutants[i].clue}` }
    : { name: `변형 ${i + 1}`, group: 'mutants', status: 'pass', message: '' }));
  const all = [...own.tests, ...rows];
  const passed = all.filter((t) => t.status === 'pass').length;
  return { ...own, tests: all, passed, total: all.length, ok: passed === all.length };
}

const summary = (p) => ({
  id: p.id, createdAt: p.createdAt, kind: kindOf(p), language: p.language, difficulty: p.difficulty, title: p.title,
  unit: p.unit ?? null, step: p.step ?? null,
  ...(kindOf(p) === 'project' ? { stage: p.stage, stageCount: p.stages.length } : {}),
  concepts: p.concepts, solved: p.solved, attempts: p.attempts.length,
  best: p.attempts.reduce((m, a) => Math.max(m, a.total ? a.passed / a.total : 0), 0),
});

export async function startServer({ port = 4477, dataDir, bankDir, statusCacheMs = 0, taggingOptions } = {}) {
  const store = createStore(dataDir || await defaultDataDir());
  const bank = createBank(bankDir);
  const token = randomBytes(24).toString('hex');
  const jobs = new Map();
  let cachedProviders = null;
  let cachedAt = 0;

  async function getProviders({ fresh = false } = {}) {
    if (!fresh && statusCacheMs > 0 && cachedProviders && Date.now() - cachedAt < statusCacheMs) {
      return cachedProviders;
    }
    const status = await providerStatus();
    cachedProviders = status;
    cachedAt = Date.now();
    return status;
  }

  const auth = createAuthManager({ onChange: () => { cachedProviders = null; } });

  function startJob(work) {
    const id = randomBytes(8).toString('hex');
    const job = { status: 'running', stage: '', result: null, error: null };
    jobs.set(id, job);
    Promise.resolve().then(() => work((stage) => { job.stage = stage; }))
      .then((result) => { job.status = 'done'; job.result = result; })
      .catch((e) => { cachedProviders = null; job.status = 'error'; job.error = e.message || String(e); })
      .finally(() => setTimeout(() => jobs.delete(id), 30 * 60_000).unref());
    return { jobId: id };
  }

  async function pickProvider(body) {
    const provider = body.provider;
    if (!PROVIDERS[provider]) throw httpError(400, `AI를 고르세요 (${Object.keys(PROVIDERS).join(', ')}).`);
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    return { provider, model };
  }

  const needProvider = (name) => {
    if (!PROVIDERS[name]) throw httpError(400, `알 수 없는 AI입니다 (${Object.keys(PROVIDERS).join(', ')}).`);
    return name;
  };

  const needCode = (body) => {
    if (typeof body.code !== 'string') throw httpError(400, 'code가 필요합니다.');
    if (body.code.length > CODE_LIMIT) throw httpError(413, '코드가 너무 깁니다.');
    return body.code;
  };
  const codeKind = (p) => { if (kindOf(p) === 'audit') throw httpError(400, '이 유형에는 코드 실행이 없습니다.'); };
  /** The learner's true/false verdicts and reasons for an audit problem, cut to shape. */
  const judgement = (p, body) => ({
    verdicts: p.claims.map((_c, i) => (body.verdicts?.[i] === true ? true : body.verdicts?.[i] === false ? false : null)),
    notes: p.claims.map((_c, i) => String(body.notes?.[i] ?? '').slice(0, 2000)),
  });

  const linked = linkedPractice(store, publicView);
  const tags = tagging(store, taggingOptions);
  async function createProblem(record) {
    const saved = await store.create(record);
    await tags.notify(saved.id);
    return saved;
  }
  const routes = [
    ...tags.routes,
    ...linked.routes,
    ['GET', /^\/api\/state$/, async () => {
      const [providers, tools, problems, settings, ready] = await Promise.all([getProviders(), toolchains(), store.list(), store.settings(), bank.keys()]);
      return {
        providers, toolchains: tools, settings,
        languages: Object.fromEntries(Object.entries(LANGUAGES).map(([k, v]) => [k, { label: v.label, available: tools[k] }])),
        difficulties: Object.fromEntries(Object.entries(DIFFICULTIES).map(([k, v]) => [k, v.label])),
        sizes: Object.fromEntries(Object.entries(SIZES).map(([k, v]) => [k, v.label])),
        kinds: KIND_LABELS, projectStages: PROJECT_STAGES, curriculum: curriculumView(ready),
        home: homeView(),
        problems: problems.map(summary),
      };
    }],
    ['GET', /^\/api\/providers$/, async () => ({ providers: await getProviders({ fresh: true }), logins: auth.all() })],
    ['POST', /^\/api\/providers\/([a-z0-9]+)\/login$/, async ([, name], body) => {
      const provider = needProvider(name);
      const mode = body.mode === 'code' ? 'code' : 'browser';
      return auth.start(provider, { mode });
    }],
    ['GET', /^\/api\/providers\/([a-z0-9]+)\/login$/, async ([, name]) => {
      const provider = needProvider(name);
      const login = auth.get(provider);
      if (login.status !== 'running') {
        const providers = await getProviders({ fresh: login.status === 'done' });
        return { login, providers };
      }
      return { login };
    }],
    ['POST', /^\/api\/providers\/([a-z0-9]+)\/login\/input$/, async ([, name], body) => auth.sendInput(needProvider(name), body.code)],
    ['POST', /^\/api\/providers\/([a-z0-9]+)\/login\/cancel$/, async ([, name]) => auth.cancel(needProvider(name))],
    ['POST', /^\/api\/providers\/([a-z0-9]+)\/logout$/, async ([, name]) => {
      await auth.logout(needProvider(name));
      return { ok: true, providers: await getProviders({ fresh: true }) };
    }],
    ['PUT', /^\/api\/settings$/, async (_m, body) => {
      const s = {
        provider: PROVIDERS[body.provider] ? body.provider : 'claude',
        models: Object.fromEntries(Object.keys(PROVIDERS).map((k) => [k, String(body.models?.[k] || '').slice(0, 80)])),
        autoReview: body.autoReview !== false,
      };
      return store.saveSettings(s);
    }],
    ['GET', /^\/api\/jobs\/([a-f0-9]+)$/, async ([, id]) => {
      const job = jobs.get(id);
      if (!job) throw httpError(404, '작업을 찾을 수 없습니다 (서버가 다시 시작됐을 수 있습니다).');
      return job;
    }],
    ['POST', /^\/api\/problems$/, async (_m, body) => {
      const context = 'derivation' in body ? await linked.prepare(body) : null;
      const language = body.language;
      if (!LANGUAGES[language]) throw httpError(400, '언어를 고르세요.');
      if (!(await toolchains())[language]) throw httpError(400, `${LANGUAGES[language].label} 실행 도구가 이 컴퓨터에 없습니다.`);
      let kind = body.kind ?? 'implement';
      let size = body.size ?? 'normal';
      let difficulty = body.difficulty;
      let ctx = null;
      let step = null;
      if (body.unit != null) {
        // A curriculum step decides kind, size and difficulty; the browser only names the step.
        ctx = unitContext(language, String(body.unit));
        if (!ctx) throw httpError(400, '진도표에 없는 단원입니다.');
        difficulty = ctx.unit.difficulty;
        if (body.step != null) {
          const key = ctx.unit.steps[body.step];
          if (!Number.isInteger(body.step) || !key) throw httpError(400, '단원에 없는 단계입니다.');
          step = body.step;
          ({ kind, size } = STEPS[key]);
        }
      }
      if (!isKind(kind)) throw httpError(400, '문제 유형을 고르세요.');
      if (!SIZES[size]) throw httpError(400, '분량을 고르세요.');
      if (!DIFFICULTIES[difficulty]) throw httpError(400, '난이도를 고르세요.');
      const fresh = (g, extra) => ({
        id: store.newId(), createdAt: new Date().toISOString(),
        language, difficulty, size, unit: ctx ? ctx.unit.id : null, step, ...extra,
        ...g, ...(g.kind === 'audit' ? { verdicts: g.claims.map(() => null), notes: g.claims.map(() => '') } : { code: g.starter_code }),
        ...(g.kind === 'project' ? { stage: 0, stageStart: [g.starter_code], solutionStage: -1 } : {}),
        hintsShown: 0, solved: false, solutionViewed: false, attempts: [], chat: [],
      });
      // A curriculum step with a problem made ahead opens at once and needs no AI.
      // `fresh: true` (the "one more" button) asks the AI for a new one all the same.
      const made = step != null && body.fresh !== true ? await bank.get(language, ctx.unit.id, step) : null;
      if (made) {
        const key = bankKey(language, ctx.unit.id, step);
        return startJob(async () => {
          const have = (await store.list()).find((p) => p.bank === key);
          return publicView(have || await createProblem(fresh(made, { topic: '', provider: 'bank', bank: key })));
        });
      }
      const { provider, model } = await pickProvider(body);
      const topic = String(body.topic || '').slice(0, 200).trim();
      const note = String(body.note || '').slice(0, 1000).trim();
      return startJob(async (onStage) => {
        const recent = (await store.list()).filter((p) => p.language === language).slice(0, 12)
          .map((p) => ({ kind: kindOf(p), title: p.title, concepts: p.concepts, solved: p.solved, attempts: p.attempts.length }));
        const g = await generateProblem({ provider, model, kind, size, language, difficulty, topic, note, recent, context, unit: ctx?.unit, earlier: ctx?.earlier, first: step === 0 }, onStage);
        const record = fresh(g, { topic, provider });
        if (context) record.derivation = context.derivation;
        return linked.problemView(await createProblem(record));
      });
    }],
    ['GET', /^\/api\/problems\/([a-z0-9]+)$/, async ([, id]) => linked.problemView(await store.get(id))],
    ['DELETE', /^\/api\/problems\/([a-z0-9]+)$/, async ([, id]) => {
      await store.remove(id);
      await tags.forget(id).catch(() => console.warn('Tag cleanup unavailable'));
      return { ok: true };
    }],
    ['PUT', /^\/api\/problems\/([a-z0-9]+)\/code$/, async ([, id], body) => {
      const code = needCode(body);
      await store.update(id, (p) => { codeKind(p); p.code = code; });
      return { ok: true };
    }],
    ['PUT', /^\/api\/problems\/([a-z0-9]+)\/draft$/, async ([, id], body) => {
      await store.update(id, (p) => {
        if (kindOf(p) !== 'audit') throw httpError(400, '판정이 있는 유형이 아닙니다.');
        Object.assign(p, judgement(p, body));
      });
      return { ok: true };
    }],
    ['POST', /^\/api\/problems\/([a-z0-9]+)\/run$/, async ([, id], body) => {
      const code = needCode(body);
      const p = await store.update(id, (q) => { codeKind(q); q.code = code; });
      if (kindOf(p) === 'project') return runTests(p.language, code, stageGroups(p.stages, p.stage, { hidden: false }));
      if (kindOf(p) === 'pin') return runTests(p.language, p.subject_code, { mine: code });
      return runTests(p.language, code, { public: p.public_tests });
    }],
    ['POST', /^\/api\/problems\/([a-z0-9]+)\/submit$/, async ([, id], body) => {
      const p = await store.get(id);
      let attempt;
      if (kindOf(p) === 'audit') {
        // Graded against what the claim tests proved when the problem was made. The reply says how
        // many verdicts are right, never which: the learner may read again and retry.
        const j = judgement(p, body);
        if (j.verdicts.includes(null)) throw httpError(400, '모든 주장에 사실/거짓을 골라 주세요.');
        const passed = p.claims.filter((c, i) => c.holds === j.verdicts[i]).length;
        attempt = { ...j, status: 'done', passed, total: p.claims.length, ok: passed === p.claims.length };
      } else if (kindOf(p) === 'pin') {
        attempt = { code: needCode(body), ...(await gradePin(p, needCode(body))) };
      } else {
        const code = needCode(body);
        // A project stage is graded against every stage so far: new work must not break old work.
        const groups = kindOf(p) === 'project' ? stageGroups(p.stages, p.stage) : { public: p.public_tests, hidden: p.hidden_tests };
        attempt = { code, ...(await runTests(p.language, code, groups)) };
        if (kindOf(p) === 'project') attempt.stage = p.stage;
      }
      attempt = { id: randomBytes(6).toString('hex'), at: new Date().toISOString(), ...attempt, review: null };
      await store.update(id, (q) => {
        if (attempt.code !== undefined) q.code = attempt.code;
        else { q.verdicts = attempt.verdicts; q.notes = attempt.notes; }
        if (kindOf(q) === 'project') {
          if (attempt.stage !== q.stage) throw httpError(409, '그 사이에 단계가 바뀌었습니다. 다시 채점해 주세요.');
          if (attempt.ok && q.stage < q.stages.length - 1) {
            q.stage++;
            q.stageStart[q.stage] = attempt.code;
            q.hintsShown = 0;
            attempt.advanced = true;
          } else if (attempt.ok) q.solved = true;
          q.attempts.push(attempt);
          return;
        }
        q.attempts.push(attempt);
        if (attempt.ok) q.solved = true;
      });
      if (attempt.advanced) await tags.notify(id);
      return attempt;
    }],
    ['POST', /^\/api\/problems\/([a-z0-9]+)\/review$/, async ([, id], body) => {
      const { provider, model } = await pickProvider(body);
      const p = await store.get(id);
      const attempt = p.attempts.find((a) => a.id === body.attemptId);
      if (!attempt) throw httpError(404, '제출 기록을 찾을 수 없습니다.');
      return startJob(async (onStage) => {
        onStage(kindOf(p) === 'audit' ? 'AI가 판정을 읽는 중…' : 'AI가 코드를 읽는 중…');
        const review = await ask(provider, reviewPrompt(forTutor(p, attempt.stage), attempt), { model });
        await store.update(id, (q) => { const a = q.attempts.find((x) => x.id === attempt.id); if (a) a.review = review; });
        return { attemptId: attempt.id, review };
      });
    }],
    ['POST', /^\/api\/problems\/([a-z0-9]+)\/ask$/, async ([, id], body) => {
      const { provider, model } = await pickProvider(body);
      let selection = null;
      if (body.selection != null) {
        const text = String(body.selection.text ?? '').slice(0, SELECTION_LIMIT);
        if (!text.trim() || !isAskSource(body.selection.source)) throw httpError(400, '선택한 부분을 읽지 못했습니다. 다시 선택해 주세요.');
        selection = { text, source: body.selection.source };
      }
      const question = String(body.question || '').trim().slice(0, 4000) || (selection ? '선택한 부분이 무슨 뜻인지 설명해 주세요.' : '');
      if (!question) throw httpError(400, '질문을 입력하세요.');
      const p = await store.get(id);
      const state = kindOf(p) === 'audit' ? judgement(p, body) : { code: needCode(body) };
      return startJob(async (onStage) => {
        onStage('AI가 답을 쓰는 중…');
        const answer = await ask(provider, askPrompt(forTutor(p), state, question, { selection, history: p.chat.slice(-HISTORY_TURNS) }), { model });
        const entry = { at: new Date().toISOString(), question, answer, ...(selection ? { selection } : {}) };
        await store.update(id, (q) => { q.chat.push(entry); });
        return entry;
      });
    }],
    ['POST', /^\/api\/problems\/([a-z0-9]+)\/hint$/, async ([, id]) =>
      store.update(id, (p) => {
        const hints = kindOf(p) === 'project' ? p.stages[p.stage].hints : p.hints;
        p.hintsShown = Math.min(hints.length, p.hintsShown + 1);
        return { hints: hints.slice(0, p.hintsShown), hintCount: hints.length };
      })],
    // Asking for the answer: the reference solution, or for an audit which claims are false and why.
    ['POST', /^\/api\/problems\/([a-z0-9]+)\/solution$/, async ([, id]) =>
      store.update(id, (p) => { if (kindOf(p) === 'project') p.solutionStage = p.stage; else p.solutionViewed = true; return linked.problemView(p); })],
    ['POST', /^\/api\/problems\/([a-z0-9]+)\/reset$/, async ([, id]) =>
      store.update(id, (p) => {
        if (kindOf(p) === 'audit') { p.verdicts = p.claims.map(() => null); p.notes = p.claims.map(() => ''); } else p.code = kindOf(p) === 'project' ? p.stageStart[p.stage] : p.starter_code;
        return linked.problemView(p);
      })],
  ];

  const readBody = (req) => new Promise((ok, fail) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) { fail(Object.assign(httpError(413, '요청이 너무 큽니다.'),{code:'BODY_TOO_LARGE'})); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size>BODY_LIMIT) return;
      if (!chunks.length) return ok({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        ok(v && typeof v === 'object' ? v : {});
      } catch { fail(httpError(400, '잘못된 JSON')); }
    });
    req.on('error', fail);
  });

  const tokenOk = (given) => {
    const a = Buffer.from(String(given || ''));
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  async function serveStatic(pathname, res) {
    let base = PUBLIC;
    let rel = pathname === '/' ? '/index.html' : pathname;
    if (rel.startsWith('/vs/')) { base = MONACO; rel = rel.slice(3); }
    const full = resolve(base, '.' + rel);
    if (full !== base && !full.startsWith(base + sep)) throw httpError(403, 'forbidden');
    let data;
    try { data = await readFile(full); } catch { throw httpError(404, 'not found'); }
    if (base === PUBLIC && rel === '/index.html') data = Buffer.from(data.toString('utf8').replace('__SUTDOL_TOKEN__', token));
    res.writeHead(200, {
      'content-type': MIME[extname(full)] || 'application/octet-stream',
      'cache-control': base === MONACO ? 'max-age=86400' : 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(data);
  }

  const server = createServer(async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    try {
      const actualPort = server.address().port;
      const host = String(req.headers.host || '');
      if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) throw httpError(403, 'Host 헤더가 올바르지 않습니다.');
      const url = new URL(req.url, `http://${host}`);
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw httpError(405, 'method not allowed');
        await serveStatic(decodeURIComponent(url.pathname), res);
        return;
      }
      if (!tokenOk(req.headers['x-sutdol-token'])) throw httpError(403, '토큰이 없거나 틀렸습니다. 페이지를 새로고침하세요.');
      for (const [method, re, handler] of routes) {
        const m = req.method === method && re.exec(url.pathname);
        if (!m) continue;
        const body = method === 'GET' ? {} : await readBody(req);
        send(200, await handler(m, body));
        return;
      }
      throw httpError(404, '없는 API');
    } catch (e) {
      if (!e.status) console.error(e);
      if (!res.headersSent) send(e.status || 500, { error: e.message || '서버 오류',
        ...(e.status && e.code ? {code:e.code, retryable:e.status>=500 || e.code==='BUSY'} : {}) });
      else res.end();
    }
  });

  await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', ok); });
  return { server, token, store, port: server.address().port, url: `http://127.0.0.1:${server.address().port}`, close: async () => { auth.closeAll(); await tags.close(); return new Promise((r) => server.close(r)); } };
}
