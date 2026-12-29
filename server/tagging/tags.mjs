import { check, digest, found, problemDigest, string } from './base.mjs';
import { active } from './search.mjs';

const normalize = (s) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
export function extraction(reply, chunk, text) {
  check(reply.chunkId === chunk.id && Array.isArray(reply.concepts) && reply.concepts.length <= 12);
  return reply.concepts.map((entry) => {
    const { scope, quote, occurrence = 0 } = entry;
    check(['general', 'python', 'rust'].includes(scope) && Array.isArray(entry.aliases) && entry.aliases.length <= 6);
    string(quote, 240);
    check(Number.isInteger(occurrence) && occurrence >= 0 && occurrence < 4000);
    let at = -1;
    for (let n = 0; n <= occurrence; n++) {
      at = text.indexOf(quote, at + 1);
      check(at >= 0);
    }
    const label = string(entry.label, 60),
      key = scope + ':' + normalize(label);
    const conceptId = digest(key).slice(0, 24);
    const start = chunk.start + at,
      end = start + quote.length;
    const { documentId, versionId, sectionId } = chunk;
    const id = digest([versionId, conceptId, start, end]).slice(0, 24);
    return {
      id,
      documentId,
      conceptId,
      versionId,
      sectionId,
      start,
      end,
      quote,
      concept: {
        id: conceptId,
        key,
        label,
        scope,
        definition: string(entry.definition, 300),
        aliases: entry.aliases.map((a) => string(a, 60)),
        revision: 1,
      },
    };
  });
}
export const sourceView = ({ concept, ...source }) => source;
export const applied = (m) => m.confidence >= (m.role === 'core' ? 0.85 : 0.92);
export function classify(reply, problems, candidates) {
  check(Array.isArray(reply.items) && reply.items.length === problems.length);
  return problems.map((p) => {
    const item = reply.items.find((i) => i.problemId === p.id);
    check(Array.isArray(item?.matches) && item.matches.length <= candidates.length);
    const seen = new Set();
    return item.matches
      .map((m) => {
        const { sourceId, conceptId, role, problemField, problemExcerpt, confidence } = m;
        check(candidates.some((s) => s.id === sourceId && s.conceptId === conceptId));
        check(
          !seen.has(sourceId) &&
            ['core', 'application'].includes(role) &&
            Number.isFinite(confidence) &&
            confidence >= 0 &&
            confidence <= 1,
        );
        seen.add(sourceId);
        string(problemExcerpt, 500);
        check(
          ['title', 'description', 'stageDescription'].includes(problemField) &&
            p[problemField]?.includes(problemExcerpt),
        );
        return { sourceId, conceptId, role, problemField, problemExcerpt, confidence, reason: string(m.reason, 200) };
      })
      .filter((m) => m.confidence >= 0.6);
  });
}
export function refreshConcepts(c) {
  const old = new Map(c.concepts.map((a) => [a.id, a]));
  const map = new Map();
  for (const s of c.sources) {
    if (!map.has(s.conceptId)) map.set(s.conceptId, { ...s.concept, status: 'active' });
  }
  for (const o of c.overrides) {
    if (!map.has(o.conceptId) && o.action !== 'auto') {
      const a = old.get(o.conceptId);
      if (a) map.set(a.id, { ...a, aliases: [], definition: '', status: 'orphan' });
    }
  }
  c.concepts = [...map.values()];
}
export function dropVersions(c, versions) {
  const removed = new Set(c.sources.filter((s) => versions.includes(s.versionId)).map((s) => s.id));
  c.sources = c.sources.filter((s) => !removed.has(s.id));
  for (const r of c.runs) {
    if (!r.documents.some((d) => versions.includes(d.versionId))) continue;
    if (active(r) || r.status === 'paused') {
      r.status = 'cancelled';
      delete r.work;
    }
    for (const row of r.rows || []) {
      row.matches = row.matches.filter((m) => !removed.has(m.sourceId));
      row.versions = row.versions.filter((v) => !versions.includes(v));
    }
  }
  refreshConcepts(c);
}
export function byDocument(c, id) {
  return found(c.docs.find((d) => d.id === id));
}
export function byConcept(c, id) {
  return found(
    c.concepts.find((d) => d.id === id),
    'CONCEPT_MISSING',
  );
}

// Fold committed judgments newest first. A manual decision survives a later run.
export function views(c, problems) {
  const sources = new Map(c.sources.map((s) => [s.id, s]));
  const concepts = new Map(c.concepts.map((s) => [s.id, s]));
  const state = new Map(
    problems.map((p) => [
      p.id,
      { hash: problemDigest(p), seen: new Set(), matches: new Map(), overrides: new Map() },
    ]),
  );
  for (const o of c.overrides) state.get(o.problemId)?.overrides.set(o.conceptId, o);
  for (const run of c.runs) {
    if (run.revertedAt) continue;
    for (const row of run.rows || []) {
      const p = state.get(row.problemId);
      if (!p || p.hash !== row.hash || !row.versions.length) continue;
      if (row.errorCode) {
        p.failed = true;
        continue;
      }
      for (const m of row.matches) {
        const source = sources.get(m.sourceId);
        if (!source || p.seen.has(source.versionId)) continue;
        const list = p.matches.get(m.conceptId) || [];
        list.push({ ...m, source: sourceView(source), runId: run.id });
        p.matches.set(m.conceptId, list);
      }
      if (!row.matches.length || row.matches.some(applied)) for (const v of row.versions) p.seen.add(v);
    }
    if (active(run) || run.status === 'paused')
      for (const item of run.targets) if (state.has(item.id)) state.get(item.id).pending = true;
  }
  const order = (a, b) =>
    Number(applied(b)) - Number(applied(a)) ||
    Number(b.role === 'core') - Number(a.role === 'core') ||
    b.confidence - a.confidence ||
    a.conceptId.localeCompare(b.conceptId);
  const rows = [];
  for (const [problemId, p] of state) {
    const tags = [],
      details = [];
    for (const [k, o] of p.overrides) if (o.action === 'pin' && !p.matches.has(k)) p.matches.set(k, []);
    const sorted = [...p.matches]
      .map(([k, v]) => [k, v.sort(order)])
      .sort((a, b) => (a[1].length && b[1].length ? order(a[1][0], b[1][0]) : b[1].length - a[1].length));
    let count = 0;
    for (const [conceptId, evidence] of sorted) {
      const o = p.overrides.get(conceptId),
        pin = o?.action === 'pin';
      const tag = {
        conceptId,
        label: concepts.get(conceptId)?.label || o?.label,
        role: pin ? o.role : evidence[0].role,
        origin: pin ? 'pin' : 'auto',
        sourceCount: evidence.length,
        overrideRevision: o?.revision || 0,
      };
      const decision =
        o?.action === 'exclude' ? 'excluded' : pin || (applied(evidence[0]) && count++ < 4) ? 'applied' : 'held';
      if (decision === 'applied') tags.push(tag);
      details.push({ ...tag, decision, evidence });
    }
    const heldCount = details.filter((d) => d.decision === 'held').length;
    rows.push({
      problemId,
      state: tags.length
        ? 'linked'
        : heldCount
          ? 'held'
          : p.pending
            ? 'pending'
            : p.failed
              ? 'failed'
              : p.seen.size
                ? 'no_match'
                : 'unprocessed',
      tags,
      heldCount,
      details,
    });
  }
  return rows;
}
export function impacts(d, rows, c) {
  const result = {
    revision: d.revision,
    removedAutoTags: 0,
    retainedByOtherSources: 0,
    retainedPins: 0,
    affectedRuns: c.runs
      .filter((r) => (active(r) || r.status === 'paused') && r.documents.some((x) => x.id === d.id))
      .map((r) => r.id),
  };
  for (const row of rows)
    for (const t of row.details) {
      if (t.decision !== 'applied' || !t.evidence.some((e) => e.source.documentId === d.id)) continue;
      if (t.origin === 'pin') result.retainedPins++;
      else if (t.evidence.some((e) => e.source.documentId !== d.id && applied(e))) result.retainedByOtherSources++;
      else result.removedAutoTags++;
    }
  return result;
}
