import { isAskSource } from './problems.mjs';
import { extractTypedLinks, normalizeMonacoRange, NOTE_BODY_LIMIT, NOTE_TITLE_LIMIT,
  SELECTION_LIMIT, DERIVE_TOPIC_LIMIT, DERIVE_NOTE_LIMIT, COMBINE_MAX } from '../public/linked.js';

function check(ok, message = '잘못된 요청입니다.', status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}
function limited(value, max) {
  check(typeof value === 'string');
  check(value.length <= max, max + '자까지 입력할 수 있습니다.', 413);
  return value;
}
function selectionOf(p, sel) {
  check(typeof sel?.source === 'string' && isAskSource(sel.source));
  const { source, stage, range } = sel;
  const text = limited(sel.text, SELECTION_LIMIT);
  check(text.trim(), '선택한 내용이 없습니다.');
  const result = { source, text };
  if (p.kind === 'project') {
    check(stage === p.stage, '프로젝트 단계가 바뀌었습니다. 다시 선택해 주세요.', 409);
    result.stage = stage;
  } else check(stage == null);
  const audit = p.kind === 'audit';
  const allowed = {
    solution: !audit, tests: !audit, reference: !audit && !!p.solution,
    correct: audit && !!p.solution, report: audit, before: audit, after: audit,
    hint: !!p.hints.length, bug: !!p.bug_summary,
  };
  check(allowed[source] !== false, '현재 볼 수 없는 출처입니다.');
  if (range != null) {
    result.range = normalizeMonacoRange(range);
    check(result.range && Object.entries(result.range).every(([k,v]) => range[k] === v));
  }
  return result;
}
function noteFields(input, origin) {
  const body = limited(input.body, NOTE_BODY_LIMIT);
  check(body.trim() || origin, '메모 내용을 입력하세요.');
  const title = limited(input.title ?? '', NOTE_TITLE_LIMIT).trim()
    || (body.trim() || origin.selection.text.trim()).split(/\r?\n/)[0].slice(0, 60);
  return { title, body };
}
async function missing(read, id) {
  try { await read(id); return false; }
  catch (e) { if (e.status === 404) return true; throw e; }
}

export function linkedPractice(store, publicView) {
  async function noteView(note, ids) {
    const o = note.origin;
    if (!o) return note;
    const gone = ids ? !ids.has(o.problemId) : await missing(store.get, o.problemId);
    return { ...note, origin: { ...o, missing: gone } };
  }
  async function problemView(p) {
    const view = publicView(p);
    if (!p.derivation) return view;
    const sources = await Promise.all(p.derivation.sources.map(async s => ({
      ...s, missing: await missing(s.type === 'note' ? store.getNote : store.get, s.id),
    })));
    return { ...view, derivation: { ...p.derivation, sources } };
  }
  async function prepare(body) {
    const { sources, selection } = body.derivation ?? {};
    check(Array.isArray(sources) && sources.length && sources.length <= COMBINE_MAX);
    check(!['unit','step','fresh','count'].some(key => key in body));
    limited(body.topic ?? '', DERIVE_TOPIC_LIMIT);
    const request = limited(body.note ?? '', DERIVE_NOTE_LIMIT);
    const note = sources.length === 1 && sources[0]?.type === 'note';
    check(selection == null || (!note && sources.length === 1));
    const mode = note ? 'note' : selection ? 'selection' : sources.length > 1 ? 'combine' : 'problem';
    const derivation = {mode, sources: [], selection: null, request};
    // Only explicitly chosen material goes to the generator, never a full problem record.
    const material = [];
    for (const ref of sources) {
      check(ref?.type === (note ? 'note' : 'problem') && typeof ref.id === 'string');
      const {type, id} = ref;
      check(!derivation.sources.some(s => s.id === id), '같은 문제를 두 번 고를 수 없습니다.');
      if (note) {
        const n = await store.getNote(id);
        check(n.revision === ref.revision, '노트가 변경되었습니다. 최신본을 확인해 주세요.', 409);
        derivation.sources.push({type, id, title:n.title, revision:n.revision});
        material.push({title:n.title, body:n.body, quote:n.origin?.selection.text});
      } else {
        const p = publicView(await store.get(id));
        derivation.sources.push({type,id,title:p.title});
        if (selection != null) derivation.selection = selectionOf(p, selection);
        const {title, language, kind, concepts, description} = p;
        material.push({title,language,kind,concepts,description,stage:p.stages?.[p.stage]?.description});
      }
    }
    return {derivation, material};
  }
  async function graph() {
    const [problems, notes] = await Promise.all([store.list(), store.listNotes()]);
    const nodes = [], edges = [], seen = new Set();
    for (const [type, docs] of [['problem',problems],['note',notes]]) {
      for (const {id,title} of docs) nodes.push({type,id,title});
    }
    const keys = new Set(nodes.map(n => n.type + ':' + n.id));
    function edge(from, {type,id}, relation) {
      const target = type + ':' + id;
      const key = [from.type,from.id,target,relation].join('/');
      if (!keys.has(target) || (from.type === type && from.id === id) || seen.has(key)) return;
      seen.add(key);
      edges.push({from,to:{type,id},relation});
    }
    for (const n of notes) {
      const from = {type:'note',id:n.id};
      if (n.origin) edge(from,{type:'problem',id:n.origin.problemId},'quote');
      for (const link of extractTypedLinks(n.body)) edge(from,link,'link');
    }
    for (const p of problems) {
      for (const s of p.derivation?.sources ?? []) edge({type:'problem',id:p.id},s,'derived');
    }
    return {nodes,edges};
  }
  const single = /^\/api\/notes\/([a-z0-9]+)$/;
  const routes = [
    ['GET', /^\/api\/graph$/, graph],
    ['GET', /^\/api\/notes$/, async () => {
      const notes = await store.listNotes();
      const ids = new Set((await store.list()).map(p => p.id));
      return { notes: await Promise.all(notes.map(n => noteView(n, ids))) };
    }],
    ['GET', single, async ([,id]) => noteView(await store.getNote(id))],
    ['POST', /^\/api\/notes$/, async (_, input) => {
      let origin = null;
      if (input.origin != null) {
        check(typeof input.origin.problemId === 'string');
        const p = publicView(await store.get(input.origin.problemId));
        origin = {problemId:p.id, title:p.title, selection:selectionOf(p,input.origin.selection)};
      }
      const now = new Date().toISOString();
      return noteView(await store.createNote({
        id:store.newId(), ...noteFields(input,origin), origin, revision:1, createdAt:now, updatedAt:now,
      }));
    }],
    ['PUT', single, async ([,id], input) => {
      check(Number.isInteger(input.revision) && !('origin' in input));
      return noteView(await store.changeNote(id,input.revision,n => noteFields(input,n.origin)));
    }],
    ['DELETE', single, async ([,id], input) => {
      check(Number.isInteger(input.revision));
      return store.changeNote(id,input.revision);
    }],
  ];
  return {routes, prepare, problemView};
}
