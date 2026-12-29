// Connection Graph UI: SVG interactive graph canvas + keyboard-accessible sidebar list + node inspector.
// Never mutates raw graph data; never triggers AI or generation calls on open/pan/filter.
import { COMBINE_MIN, COMBINE_MAX, buildGraphView, computeGraphLayout, refKey } from './linked.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, text = null) => {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, String(v));
  if (text != null) n.textContent = text;
  return n;
};

const NODE_W = 178;
const NODE_H = 46;

function fitLabel(text, maxUnits = 20) {
  let out = '';
  let units = 0;
  for (const ch of String(text ?? '')) {
    const w = ch.charCodeAt(0) > 0x024f ? 1.85 : 1;
    if (units + w > maxUnits) return `${out.trimEnd()}…`;
    out += ch;
    units += w;
  }
  return out;
}

/** Distance from center of an axis-aligned box (hw x hh) to its border along unit vector (ux, uy). */
function boxBorderOffset(ux, uy, hw, hh) {
  const tx = Math.abs(ux) > 1e-6 ? hw / Math.abs(ux) : Infinity;
  const ty = Math.abs(uy) > 1e-6 ? hh / Math.abs(uy) : Infinity;
  return Math.min(tx, ty);
}

export function createGraphUI(ctx) {
  const { $, el, S, api, toast, guard, openProblem, openNote, openDeriveFromProblem, openDeriveFromNote, openCombineProblems, setCenterView, onGraphUpdated } = ctx;

  let seq = 0;
  let dirty = true;
  let loadError = '';

  let focusKey = null; // node key centered on when scope === 'neighbors'
  let scope = 'all'; // 'neighbors' | 'all'
  let typeFilter = 'all'; // 'all' | 'problem' | 'note'
  let query = '';
  let selectedKey = null;
  let combineIds = []; // ordered list of selected problem IDs (never notes)

  // Pan & zoom transform state for the SVG scene.
  let tx = 0;
  let ty = 0;
  let scale = 1;
  let needsFit = true;
  let dragging = null;

  const liveTitles = () => {
    const m = new Map();
    for (const p of S.state?.problems || []) m.set(`problem:${p.id}`, p.title);
    for (const n of S.notes || []) m.set(`note:${n.id}`, n.title);
    return m;
  };

  async function ensureLoaded({ force = false } = {}) {
    if (!dirty && !force && S.graph) return S.graph;
    const mySeq = ++seq;
    loadError = '';
    try {
      const data = await api('GET', '/api/graph');
      if (mySeq !== seq) return S.graph; // discard stale response
      S.graph = {
        nodes: Array.isArray(data?.nodes) ? data.nodes : [],
        edges: Array.isArray(data?.edges) ? data.edges : [],
      };
      dirty = false;
      // Drop any combine IDs that no longer exist.
      const existingProbs = new Set(S.graph.nodes.filter((n) => n.type === 'problem').map((n) => n.id));
      combineIds = combineIds.filter((id) => existingProbs.has(id));
      if (S.centerView === 'graph' || S.side === 'graph') render();
      onGraphUpdated();
      return S.graph;
    } catch (e) {
      if (mySeq !== seq) return S.graph;
      loadError = e.message || '연결 지도를 불러오지 못했습니다.';
      if (S.centerView === 'graph' || S.side === 'graph') render();
      return null;
    }
  }

  function invalidate() {
    dirty = true;
    if (S.centerView === 'graph' || S.side === 'graph' || S.centerView === 'note') {
      ensureLoaded({ force: true }).catch(() => {});
    }
  }

  async function openGraph({ center = null } = {}) {
    const activeCenter = center
      || (S.problem ? { type: 'problem', id: S.problem.id } : null);
    focusKey = activeCenter ? refKey(activeCenter) : null;
    selectedKey = focusKey;
    scope = focusKey ? 'neighbors' : 'all';
    needsFit = true;
    setCenterView('graph');
    render();
    await ensureLoaded({ force: dirty });
    if (focusKey && S.graph && !S.graph.nodes.some((n) => refKey(n) === focusKey)) {
      focusKey = null;
      selectedKey = null;
      scope = 'all';
    }
    needsFit = true;
    render();
  }

  function toggleCombineProblem(problemId) {
    const idx = combineIds.indexOf(problemId);
    if (idx >= 0) {
      combineIds.splice(idx, 1);
    } else {
      if (combineIds.length >= COMBINE_MAX) {
        toast(`문제 합치기는 최대 ${COMBINE_MAX}개까지 선택할 수 있습니다.`);
        return;
      }
      combineIds.push(problemId);
    }
    render();
  }

  async function openNode(node) {
    if (!node) return;
    if (node.type === 'problem') await openProblem(node.id);
    else if (node.type === 'note') await openNote(node.id);
  }

  async function deriveFromNode(node) {
    if (!node) return;
    if (node.type === 'problem') {
      await openDeriveFromProblem(node.id);
    } else if (node.type === 'note') {
      let note = S.notes.find((n) => n.id === node.id);
      if (!note) note = await api('GET', `/api/notes/${node.id}`);
      await openDeriveFromNote(note);
    }
  }

  function applyTransform() {
    const root = $('graph-svg').querySelector('#graph-viewport');
    if (root) root.setAttribute('transform', `translate(${tx} ${ty}) scale(${scale})`);
  }

  function fitToView(positions) {
    const wrap = $('graph-canvas-wrap');
    const w = wrap.clientWidth || 720;
    const h = wrap.clientHeight || 480;
    if (!positions.size) {
      tx = w / 2;
      ty = h / 2;
      scale = 1;
      applyTransform();
      return;
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of positions.values()) {
      minX = Math.min(minX, p.x - NODE_W / 2 - 36);
      maxX = Math.max(maxX, p.x + NODE_W / 2 + 36);
      minY = Math.min(minY, p.y - NODE_H / 2 - 36);
      maxY = Math.max(maxY, p.y + NODE_H / 2 + 36);
    }
    const bw = Math.max(200, maxX - minX);
    const bh = Math.max(140, maxY - minY);
    scale = Math.max(0.35, Math.min(1.15, Math.min(w / bw, h / bh)));
    tx = w / 2 - ((minX + maxX) / 2) * scale;
    ty = h / 2 - ((minY + maxY) / 2) * scale;
    applyTransform();
  }

  function syncToolbar(view) {
    const probTab = $('graph-tab-problem');
    if (S.problem) {
      probTab.hidden = false;
      probTab.textContent = S.problem.title;
    } else {
      probTab.hidden = true;
    }

    const canNeighbors = !!(focusKey && view.hasFocus);
    $('btn-graph-scope-neighbors').disabled = !canNeighbors;
    $('btn-graph-scope-neighbors').setAttribute('aria-pressed', String(scope === 'neighbors' && canNeighbors));
    $('btn-graph-scope-all').setAttribute('aria-pressed', String(scope === 'all' || !canNeighbors));

    if ($('graph-search').value !== query) $('graph-search').value = query;
    if ($('graph-side-search').value !== query) $('graph-side-search').value = query;

    for (const b of document.querySelectorAll('#graph-filter button, #graph-side-filter button')) {
      b.setAttribute('aria-pressed', String(b.dataset.gfilter === typeFilter));
    }

    const cbar = $('graph-combine-bar');
    cbar.hidden = combineIds.length === 0;
    $('graph-combine-count').textContent = `${combineIds.length}/${COMBINE_MAX} 문제 선택 (2–${COMBINE_MAX}개)`;
    $('btn-graph-combine').disabled = combineIds.length < COMBINE_MIN || combineIds.length > COMBINE_MAX;
    $('btn-graph-deselect').disabled = !selectedKey;
  }

  function renderSideList(view) {
    const list = $('graph-side-list');
    const empty = $('graph-side-empty');
    if (!view.nodes.length) {
      list.replaceChildren();
      empty.hidden = false;
      empty.textContent = loadError || (S.graph?.nodes?.length ? '필터에 맞는 노드가 없습니다.' : '표시할 노드가 없습니다.');
      return;
    }
    empty.hidden = true;
    const rows = view.nodes.map((n) => {
      const outList = view.outgoing.get(n.key) || [];
      const inList = view.incoming.get(n.key) || [];
      const combineIdx = n.type === 'problem' ? combineIds.indexOf(n.id) : -1;
      const disableAdd = n.type === 'problem' && combineIdx === -1 && combineIds.length >= COMBINE_MAX;
      return el('li', {
        class: selectedKey === n.key ? 'active' : '',
        tabindex: 0,
        'data-node-key': n.key,
        onclick: (e) => {
          if (e.target.closest('input')) return;
          if ((e.ctrlKey || e.metaKey) && n.type === 'problem') { toggleCombineProblem(n.id); return; }
          selectedKey = n.key;
          render();
        },
        ondblclick: guard(() => openNode(n)),
        onkeydown: (e) => {
          if (e.key === 'Enter') { e.preventDefault(); guard(() => openNode(n))(); }
          else if (e.key === ' ') { e.preventDefault(); selectedKey = n.key; render(); }
        },
      },
      el('div', { class: 'graph-side-row' },
        n.type === 'problem'
          ? el('input', {
            type: 'checkbox',
            checked: combineIdx >= 0,
            disabled: disableAdd,
            title: disableAdd ? `최대 ${COMBINE_MAX}개까지 선택할 수 있습니다.` : '문제 합치기에 포함',
            'aria-label': `${n.title} 합치기 선택`,
            onchange: () => toggleCombineProblem(n.id),
          })
          : null,
        combineIdx >= 0 ? el('span', { class: 'combine-order' }, String(combineIdx + 1)) : null,
        el('span', { class: `type-pill ${n.type}` }, n.type === 'problem' ? '문제' : '노트'),
        el('span', { class: 'p-title' }, n.title)),
      el('div', { class: 'graph-side-counts' }, `원본·참조 ${outList.length} · 백링크 ${inList.length}`));
    });
    list.replaceChildren(...rows);
  }

  function renderInspector(view) {
    const box = $('graph-inspector');
    const node = selectedKey ? view.nodeMap.get(selectedKey) : null;
    if (!node) {
      box.replaceChildren(
        el('p', { class: 'muted' }, '노드를 선택하면 원본·참조와 백링크를 볼 수 있습니다. 더블클릭 또는 Enter로 바로 엽니다.'),
        el('p', { class: 'muted' }, '문제 노드 여러 개를 Ctrl+클릭하거나 왼쪽 목록 체크박스로 선택해 바로 합쳐서 출제할 수 있습니다.'));
      return;
    }

    const outItems = view.outgoing.get(node.key) || [];
    const inItems = view.incoming.get(node.key) || [];
    const combineIdx = node.type === 'problem' ? combineIds.indexOf(node.id) : -1;
    const disableAdd = node.type === 'problem' && combineIdx === -1 && combineIds.length >= COMBINE_MAX;

    const relRows = (entries, isOutgoing) => {
      if (!entries.length) return el('p', { class: 'muted' }, '없음');
      return el('ul', { class: 'graph-rel-list' }, ...entries.map((entry) => {
        const other = isOutgoing ? entry.target : entry.source;
        return el('li', {},
          el('span', { class: `type-pill ${other.type}` }, other.type === 'problem' ? '문제' : '노트'),
          el('button', {
            type: 'button',
            class: 'derive-src-btn',
            onclick: () => { selectedKey = other.key; render(); },
            ondblclick: guard(() => openNode(other)),
          }, other.title),
          el('span', { class: 'graph-rel-tag' }, entry.label));
      }));
    };

    box.replaceChildren(...[
      el('div', { class: 'row' },
        el('span', { class: `type-pill ${node.type}` }, node.type === 'problem' ? '문제' : '노트'),
        combineIdx >= 0 ? el('span', { class: 'combine-order' }, String(combineIdx + 1)) : null),
      el('h3', {}, node.title),
      el('div', { class: 'row' },
        el('button', { type: 'button', class: 'btn small primary', onclick: guard(() => openNode(node)) }, '열기'),
        el('button', { type: 'button', class: 'btn small', onclick: guard(() => deriveFromNode(node)) }, node.type === 'problem' ? '이 문제로 출제' : '이 노트로 출제'),
        el('button', {
          type: 'button', class: 'btn small',
          onclick: () => { focusKey = node.key; scope = 'neighbors'; needsFit = true; render(); },
        }, '중심 보기')),
      node.type === 'problem'
        ? el('label', { class: 'note-filter-check' },
          el('input', {
            type: 'checkbox',
            checked: combineIdx >= 0,
            disabled: disableAdd,
            onchange: () => toggleCombineProblem(node.id),
          }),
          combineIdx >= 0 ? `합치기 선택됨 (#${combineIdx + 1})` : '문제 합치기에 추가')
        : null,
      el('h4', {}, `원본·참조 (${outItems.length})`),
      relRows(outItems, true),
      el('h4', {}, `백링크 (${inItems.length})`),
      relRows(inItems, false),
    ].filter(Boolean));
  }

  function renderCanvas(view) {
    const svg = $('graph-svg');
    const empty = $('graph-empty');
    svg.replaceChildren();

    if (loadError) {
      empty.hidden = false;
      empty.replaceChildren(
        el('div', {},
          el('p', { class: 'error' }, loadError),
          el('button', { type: 'button', class: 'btn small', style: 'pointer-events:auto', onclick: guard(() => ensureLoaded({ force: true })) }, '다시 시도')));
      return;
    }

    if (!S.graph) {
      empty.hidden = false;
      empty.textContent = '연결 지도를 불러오는 중…';
      return;
    }

    if (!view.nodes.length) {
      empty.hidden = false;
      empty.textContent = S.graph.nodes.length
        ? '검색어나 필터와 일치하는 노드가 없습니다.'
        : '아직 연결할 문제나 노트가 없습니다.';
      return;
    }
    empty.hidden = true;

    const positions = computeGraphLayout(view.nodes, view.edges, scope === 'neighbors' ? focusKey : null);

    // Arrowhead markers (default and highlighted).
    const defs = svgEl('defs');
    for (const [id, fill] of [['g-arrow', '#6a6a72'], ['g-arrow-active', '#3794ff']]) {
      const m = svgEl('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
      m.append(svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill }));
      defs.append(m);
    }
    svg.append(defs);

    const vp = svgEl('g', { id: 'graph-viewport', transform: `translate(${tx} ${ty}) scale(${scale})` });

    // Edges first so nodes draw cleanly on top.
    const edgeSet = new Set(view.edges.map((e) => `${e.fromKey}->${e.toKey}`));
    for (const e of view.edges) {
      const p1 = positions.get(e.fromKey);
      const p2 = positions.get(e.toKey);
      if (!p1 || !p2) continue;
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;
      // Offset endpoints right to the node borders.
      const borderDist = boxBorderOffset(ux, uy, NODE_W / 2 + 3, NODE_H / 2 + 3);
      const padStart = Math.min(dist * 0.42, borderDist);
      const padEnd = Math.min(dist * 0.44, borderDist + 3);
      const sx = p1.x + ux * padStart;
      const sy = p1.y + uy * padStart;
      const ex = p2.x - ux * padEnd;
      const ey = p2.y - uy * padEnd;

      const isBidirectional = edgeSet.has(`${e.toKey}->${e.fromKey}`);
      const active = selectedKey && (e.fromKey === selectedKey || e.toKey === selectedKey);
      let d;
      let lx;
      let ly;
      if (isBidirectional) {
        // Gentle curve so A->B and B->A never overlap in a cycle.
        const nx = -uy * 24;
        const ny = ux * 24;
        const cx = (sx + ex) / 2 + nx;
        const cy = (sy + ey) / 2 + ny;
        d = `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`;
        lx = (sx + 2 * cx + ex) / 4;
        ly = (sy + 2 * cy + ey) / 4 - 4;
      } else {
        d = `M ${sx} ${sy} L ${ex} ${ey}`;
        lx = (sx + ex) / 2;
        ly = (sy + ey) / 2 - 5;
      }

      vp.append(svgEl('path', {
        d,
        class: `graph-edge ${active ? 'active' : ''}`,
        'marker-end': active ? 'url(#g-arrow-active)' : 'url(#g-arrow)',
      }));
      vp.append(svgEl('text', { x: lx, y: ly, class: 'graph-edge-label' }, e.label));
    }

    // Nodes: rounded rect for problems, folded-corner card for notes.
    for (const n of view.nodes) {
      const p = positions.get(n.key);
      if (!p) continue;
      const combineIdx = n.type === 'problem' ? combineIds.indexOf(n.id) : -1;
      const cls = `graph-node ${n.type}${selectedKey === n.key ? ' selected' : ''}${combineIdx >= 0 ? ' combined' : ''}`;
      const g = svgEl('g', {
        class: cls,
        transform: `translate(${p.x - NODE_W / 2} ${p.y - NODE_H / 2})`,
        tabindex: 0,
        role: 'button',
        'data-node-key': n.key,
        'aria-label': `${n.type === 'problem' ? '문제' : '노트'}: ${n.title}`,
      });
      g.append(svgEl('title', {}, `${n.type === 'problem' ? '문제' : '노트'}: ${n.title}`));

      if (n.type === 'note') {
        const fold = 10;
        const pathD = `M 4 0 L ${NODE_W - fold} 0 L ${NODE_W} ${fold} L ${NODE_W} ${NODE_H - 4} Q ${NODE_W} ${NODE_H} ${NODE_W - 4} ${NODE_H} L 4 ${NODE_H} Q 0 ${NODE_H} 0 ${NODE_H - 4} L 0 4 Q 0 0 4 0 Z`;
        g.append(svgEl('path', { d: pathD }));
      } else {
        g.append(svgEl('rect', { x: 0, y: 0, width: NODE_W, height: NODE_H, rx: 7, ry: 7 }));
      }

      g.append(svgEl('text', { x: 10, y: 16, class: 'gn-type' }, n.type === 'problem' ? '문제' : '노트'));
      const shortTitle = fitLabel(n.title, 20);
      g.append(svgEl('text', { x: 10, y: 34, class: 'gn-title' }, shortTitle));

      if (combineIdx >= 0) {
        g.append(svgEl('circle', { cx: NODE_W - 10, cy: 10, r: 9, class: 'gn-badge-bg' }));
        g.append(svgEl('text', { x: NODE_W - 10, y: 13.5, class: 'gn-badge-txt' }, String(combineIdx + 1)));
      }

      g.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (ev.ctrlKey || ev.metaKey) {
          if (n.type === 'problem') toggleCombineProblem(n.id);
          else toast('노트는 문제 합치기에 포함할 수 없습니다.', 'info');
          return;
        }
        selectedKey = n.key;
        render();
      });
      g.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        guard(() => openNode(n))();
      });
      g.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); guard(() => openNode(n))(); }
        else if (ev.key === ' ') { ev.preventDefault(); selectedKey = n.key; render(); }
      });

      vp.append(g);
    }

    svg.append(vp);
    if (needsFit) {
      needsFit = false;
      fitToView(positions);
    }
  }

  function render() {
    const view = buildGraphView(S.graph || { nodes: [], edges: [] }, {
      focusKey,
      scope,
      typeFilter,
      query,
      liveTitles: liveTitles(),
    });
    syncToolbar(view);
    renderSideList(view);
    if (S.centerView === 'graph') {
      renderCanvas(view);
      renderInspector(view);
    }
  }

  function closeGraphWorkspace() {
    setCenterView('problem');
  }

  function wire() {
    $('btn-graph-close').onclick = closeGraphWorkspace;
    $('graph-tab-problem').onclick = closeGraphWorkspace;
    $('btn-graph-scope-neighbors').onclick = () => { if (!focusKey) return; scope = 'neighbors'; needsFit = true; render(); };
    $('btn-graph-scope-all').onclick = () => { scope = 'all'; needsFit = true; render(); };

    const onSearch = (val) => { query = val; needsFit = true; render(); };
    $('graph-search').oninput = (e) => onSearch(e.target.value);
    $('graph-side-search').oninput = (e) => onSearch(e.target.value);

    for (const b of document.querySelectorAll('#graph-filter button, #graph-side-filter button')) {
      b.onclick = () => { typeFilter = b.dataset.gfilter; needsFit = true; render(); };
    }

    $('btn-graph-zoom-in').onclick = () => { scale = Math.min(2.4, scale * 1.2); applyTransform(); };
    $('btn-graph-zoom-out').onclick = () => { scale = Math.max(0.25, scale / 1.2); applyTransform(); };
    $('btn-graph-fit').onclick = () => { needsFit = true; render(); };
    $('btn-graph-deselect').onclick = () => { selectedKey = null; render(); };

    $('btn-graph-combine').onclick = () => {
      if (combineIds.length < COMBINE_MIN || combineIds.length > COMBINE_MAX) return;
      const ids = [...combineIds];
      combineIds = [];
      render();
      openCombineProblems(ids);
    };
    $('btn-graph-combine-clear').onclick = () => { combineIds = []; render(); };

    // Pan & wheel zoom on SVG background.
    const svg = $('graph-svg');
    svg.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.graph-node')) return;
      if (e.button !== 0) return;
      dragging = { startX: e.clientX, startY: e.clientY, origX: tx, origY: ty, moved: false };
      svg.setPointerCapture(e.pointerId);
      svg.classList.add('panning');
    });
    svg.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - dragging.startX;
      const dy = e.clientY - dragging.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragging.moved = true;
      tx = dragging.origX + dx;
      ty = dragging.origY + dy;
      applyTransform();
    });
    const endDrag = () => {
      if (!dragging) return;
      const wasClick = !dragging.moved;
      dragging = null;
      svg.classList.remove('panning');
      if (wasClick && selectedKey) { selectedKey = null; render(); }
    };
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      const nextScale = Math.max(0.25, Math.min(2.4, scale * factor));
      const r = svg.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      tx = mx - ((mx - tx) / scale) * nextScale;
      ty = my - ((my - ty) / scale) * nextScale;
      scale = nextScale;
      applyTransform();
    }, { passive: false });
  }

  return {
    wire,
    ensureLoaded,
    invalidate,
    openGraph,
    render,
  };
}
