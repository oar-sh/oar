// The pipeline editor's canvas: segments as cards on an SVG canvas, ports
// as typed dots (a colour per type), wires as SVG paths, routes dashed.
// Hand-written, no library. renderCanvas builds the DOM from the model;
// the lines run at right angles around the cards (pipeline-layout.mjs);
// bindCanvas wires the pointer: drag a segment, drag from an output port to
// an input port (or onto a segment, which adds the input), pan the
// background, zoom with the wheel or the buttons, drop a palette entry.
// Changes go out through the handlers; the caller changes the model
// (pipeline-model-edit.mjs) and renders again.
//
// Read-only (narrow screens, a text with errors): pan, zoom and select
// only.
//
// Run state: `stepStates`, node → { state, attempt,
// label }, puts `is-state-<state>` on the segment's card and a line under
// its title; `activeWires` (keys `<from>.<port>><to>.<port>`) animate; an
// owner gate that is held glows. The editor passes none.
//
// Fan-out: a frame encloses each fanout, its body and its join,
// labelled `fan-out <key>`; `fanoutProgress`, fanout → text (the run
// view's hook), adds e.g. ` · items 3/10 done` to that label.

import { segmentHelp } from './pipeline-help.mjs';
import {
  INPUTS_NODE,
  arrangeModel,
  drawnLines,
  edgesOf,
  fanoutFrames,
  layoutOf,
  nodePorts,
  nodeSize,
  portTypeText,
  problemsByNode,
} from './pipeline-model-edit.mjs';
import { NODE_GEOMETRY, blockedCurves, labelBox, lineHitsBox, orthogonalPath, placeLabels, routeEdges } from './pipeline-layout.mjs';

export { nodePorts, nodeSize };

const SVG_NS = 'http://www.w3.org/2000/svg';

export const CANVAS_GEOMETRY = NODE_GEOMETRY;
export const ZOOM_LIMITS = Object.freeze({ min: 0.3, max: 2.5, step: 1.2 });
export const RUN_STATE_CLASSES = Object.freeze(['waiting', 'ready', 'running', 'succeeded', 'failed', 'skipped', 'held', 'cancelled', 'superseded']);
// A pointer that moved less than this between down and up is a click.
const CLICK_SLOP = 4;

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function svg(doc, tag, attrs = {}, text = null) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null && value !== false) node.setAttribute(key, String(value));
  }
  if (text !== null) node.textContent = text;
  return node;
}

function el(doc, tag, className, text = null) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== null) node.textContent = text;
  return node;
}

/** The key of a wire: `<from node>.<port>><to node>.<port>`. */
export function wireKey(edge) {
  return `${edge.from.node}.${edge.from.port}>${edge.to.node}.${edge.to.port}`;
}

/** Where a port's dot sits, in canvas units: inputs on the left edge, outputs on the right. */
export function portPosition(at, side, index) {
  const [x, y] = at;
  return [side === 'out' ? x + CANVAS_GEOMETRY.width : x, y + CANVAS_GEOMETRY.head + index * CANVAS_GEOMETRY.row + CANVAS_GEOMETRY.row / 2];
}

/** A wire's path from one port to another: a horizontal S curve (the wire being drawn). */
export function wirePath([x1, y1], [x2, y2]) {
  const bend = Math.max(40, Math.abs(x2 - x1) / 2);
  return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
}

// The last routing, by what it was made from: a pan or a zoom renders again
// with the same cards and lines, and need not route again.
let routeCache = { key: '', value: null };

/** One of drawnLines as routeEdges takes it, with the cards at `positions`. */
function linePlan({ id, edge, fromAt, toAt }, positions) {
  const [a, b] = [positions.get(edge.from.node), positions.get(edge.to.node)];
  const dir = edge.kind === 'wire' ? 'right' : 'down';
  return { id, from: [a[0] + fromAt[0], a[1] + fromAt[1]], fromDir: dir, to: [b[0] + toAt[0], b[1] + toAt[1]], toDir: dir };
}

/**
 * The lines of `model` at `positions`, routed around the cards: { boxes,
 * wires: Map wireKey → points, routes: [{ edge, points, label }] }. A
 * route leaves its card at the bottom and goes into the top of the next;
 * several from (or into) one card spread along that edge. `budget` goes to
 * routeEdges ({ budgetMs, budgetSteps }).
 */
export function routeCanvas(model, schema, positions, budget = {}) {
  const boxes = new Map();
  for (const [node, at] of positions) {
    const size = nodeSize(model, schema, node);
    boxes.set(node, { x: at[0], y: at[1], width: size.width, height: size.height });
  }
  const lineList = drawnLines(model || {}, schema).filter(({ edge }) => boxes.has(edge.from.node) && boxes.has(edge.to.node));
  const plans = lineList.map((line) => linePlan(line, positions));
  const key = JSON.stringify([[...boxes], plans, budget]);
  let lines;
  if (routeCache.key === key) lines = routeCache.value;
  else {
    lines = routeEdges({ boxes, edges: plans, ...budget });
    routeCache = { key, value: lines };
  }
  const wires = new Map();
  for (const [id, points] of lines) if (id.startsWith('w:')) wires.set(id.slice(2), points);
  const routes = lineList.filter(({ edge }) => edge.kind === 'route').map(({ id, edge }) => ({ edge, points: lines.get(id) || [] }));
  const labels = placeLabels(routes.map(({ edge, points }, index) => ({ id: index, text: edge.label, points })), boxes, [...lines.values()]);
  routes.forEach((route, index) => { route.label = labels.get(index) || null; });
  return { boxes, wires, routes };
}

/** Lines of `model` at `positions` whose plain curve a card is in the way of. A line from a card to itself does not count: it never has a free way. */
export function blockedLines(model, schema, positions) {
  const cards = [...positions].map(([node, [x, y]]) => ({ x, y, ...nodeSize(model, schema, node) }));
  const others = drawnLines(model || {}, schema).filter(({ edge }) => edge.from.node !== edge.to.node);
  return blockedCurves(cards, others.map((line) => linePlan(line, positions))).length;
}

/** Seeds one press tries: of Arrange, of Arrange+, and of Arrange+ on more than BIG cards, where each takes a second or more. */
export const ARRANGE_TRIES = Object.freeze({ columns: 8, clear: 3, clearBig: 1 });
const BIG = 40;

/**
 * One press of Arrange (columns) or, with `clear`, of Arrange+: the model
 * arranged with the first seed from `seed` on whose layout differs from the
 * one shown; for Arrange+ it also has no more lines with a card in their way
 * (blockedLines; mostly none at all). Answers { model, seed, found }, `seed`
 * the one the next press starts with; when none of the seeds tried does, the
 * model as it was and found false.
 */
export function arrangeAgain(model, schema, seed = 0, { clear = false } = {}) {
  const { positions } = layoutOf(model || {}, schema);
  const shown = JSON.stringify(Object.fromEntries(positions));
  const limit = clear ? blockedLines(model, schema, positions) : 0;
  let left = !clear ? ARRANGE_TRIES.columns : positions.size > BIG ? ARRANGE_TRIES.clearBig : ARRANGE_TRIES.clear;
  let next = Math.max(0, Math.floor(Number(seed) || 0));
  for (let met = false; left > 0; left--) {
    const arranged = arrangeModel(model, schema, { seed: next, clear });
    next += 1;
    if (JSON.stringify(arranged.layout ?? {}) === shown) {
      // The layout shown came from this very seed (saved, then opened again): that costs no try, once.
      if (!met) left++;
      met = true;
      continue;
    }
    if (!clear || blockedLines(arranged, schema, layoutOf(arranged, schema).positions) <= limit) return { model: arranged, seed: next, found: true };
  }
  return { model, seed: next, found: false };
}

/** The view that shows every node: { x, y, k } for a canvas of `width` × `height` pixels. */
export function fitView(boxes, width, height) {
  if (!boxes.length || !(width > 0) || !(height > 0)) return { x: 0, y: 0, k: 1 };
  const left = Math.min(...boxes.map((box) => box.x)) - 30;
  const top = Math.min(...boxes.map((box) => box.y)) - 30;
  const right = Math.max(...boxes.map((box) => box.x + box.width)) + 30;
  const bottom = Math.max(...boxes.map((box) => box.y + box.height)) + 30;
  const k = Math.min(ZOOM_LIMITS.max, Math.max(ZOOM_LIMITS.min, Math.min(width / (right - left), height / (bottom - top), 1)));
  // `+ 0`: no -0 for a box at the origin.
  return { x: Math.round(-left * k) + 0, y: Math.round(-top * k) + 0, k };
}

/** A zoom by `factor` that keeps the canvas point under (px, py) where it is. */
export function zoomAt(view, factor, px, py) {
  const k = Math.min(ZOOM_LIMITS.max, Math.max(ZOOM_LIMITS.min, view.k * factor));
  const scale = k / view.k;
  return { x: px - (px - view.x) * scale, y: py - (py - view.y) * scale, k };
}

function portDot(doc, { node, port, side, at, index }) {
  const [cx, cy] = portPosition(at, side, index);
  const type = String(port.type || 'untyped').replace(/[^a-z0-9]/gi, '');
  const group = svg(doc, 'g', { class: `pipeline-port-group is-${side}`, 'data-node': node });
  const title = `${port.name}${port.type ? `: ${portTypeText(port)}` : ''}${port.required === false ? ' (optional)' : ''}`;
  const dot = svg(doc, 'circle', {
    class: `pipeline-port is-${side} type-${type}`,
    cx, cy, r: CANVAS_GEOMETRY.port,
    'data-node': node, 'data-port': port.name, 'data-side': side, 'data-type': port.type || '',
  });
  dot.append(svg(doc, 'title', {}, title));
  // A larger, invisible target for fingers and imprecise pointers.
  const hit = svg(doc, 'circle', {
    class: `pipeline-port-hit is-${side}`, cx, cy, r: CANVAS_GEOMETRY.port + 7,
    'data-node': node, 'data-port': port.name, 'data-side': side,
  });
  const label = svg(doc, 'text', {
    class: 'pipeline-port-label',
    x: side === 'out' ? cx - 10 : cx + 10, y: cy + 4,
    'text-anchor': side === 'out' ? 'end' : 'start',
  }, port.name);
  group.append(label, dot, hit);
  return group;
}

/**
 * The canvas for `model`: a `.pipeline-canvas` holding the SVG, its zoom
 * buttons and the read-only note. `view` is { x, y, k }; `selection` null,
 * { segment } or { wire: { node, port } } (the input end of a wire).
 * `arrange` adds the Arrange and Arrange+ buttons (the editor, not read-only).
 */
export function renderCanvas(doc, {
  model,
  schema,
  view = { x: 0, y: 0, k: 1 },
  selection = null,
  problems = [],
  readOnly = false,
  readOnlyNote = '',
  stepStates = null,
  activeWires = null,
  fanoutProgress = null,
  arrange = false,
} = {}) {
  const root = el(doc, 'div', `pipeline-canvas${readOnly ? ' is-read-only' : ''}`);
  const surface = svg(doc, 'svg', { class: 'pipeline-canvas-svg', role: 'img', 'aria-label': 'Pipeline canvas' });
  const viewport = svg(doc, 'g', { class: 'pipeline-viewport', transform: `translate(${view.x} ${view.y}) scale(${view.k})` });
  surface.append(viewport);
  root.append(surface);

  const { positions } = layoutOf(model || {}, schema);
  const byNode = problemsByNode(problems);
  const frames = svg(doc, 'g', { class: 'pipeline-fanouts' });
  const wires = svg(doc, 'g', { class: 'pipeline-wires' });
  const nodes = svg(doc, 'g', { class: 'pipeline-nodes' });
  viewport.append(frames, wires, nodes);

  // Behind the wires and cards: a frame around each fanout, its body and its join.
  for (const { fanout, body, join } of fanoutFrames(model || {})) {
    const members = [fanout, ...body, ...(join ? [join] : [])].filter((node) => positions.has(node));
    if (!members.length) continue;
    const boxes = members.map((node) => ({ at: positions.get(node), size: nodeSize(model, schema, node) }));
    const left = Math.min(...boxes.map(({ at }) => at[0])) - 16;
    const top = Math.min(...boxes.map(({ at }) => at[1])) - 30;
    const right = Math.max(...boxes.map(({ at, size }) => at[0] + size.width)) + 16;
    const bottom = Math.max(...boxes.map(({ at, size }) => at[1] + size.height)) + 16;
    const progress = typeof fanoutProgress?.get === 'function' ? String(fanoutProgress.get(fanout) || '') : '';
    const text = `fan-out ${fanout}${progress ? ` · ${progress}` : ''}`;
    const frame = svg(doc, 'g', { class: 'pipeline-fanout', 'data-fanout': fanout });
    const rect = svg(doc, 'rect', { class: 'pipeline-fanout-frame', x: left, y: top, width: right - left, height: bottom - top, rx: 12 });
    rect.append(svg(doc, 'title', {}, `${text}: ${members.join(', ')}`));
    frame.append(rect, svg(doc, 'text', { class: 'pipeline-fanout-label', x: left + 10, y: top + 18 }, text));
    frames.append(frame);
  }

  const routed = routeCanvas(model, schema, positions);
  for (const edge of edgesOf(model || {})) {
    if (edge.kind !== 'wire') continue;
    const key = wireKey(edge);
    const points = routed.wires.get(key);
    if (!points) continue;
    const d = orthogonalPath(points);
    const selected = selection?.wire && selection.wire.node === edge.to.node && selection.wire.port === edge.to.port;
    const path = svg(doc, 'path', {
      class: `pipeline-wire${selected ? ' is-selected' : ''}${activeWires?.has?.(key) ? ' is-active' : ''}`,
      d,
      'data-wire': key, 'data-to-node': edge.to.node, 'data-to-port': edge.to.port,
    });
    path.append(svg(doc, 'title', {}, `${edge.from.node === INPUTS_NODE ? 'inputs' : edge.from.node}.${edge.from.port} → ${edge.to.node}.${edge.to.port}`));
    // A wide, invisible twin to click on.
    const hit = svg(doc, 'path', { class: 'pipeline-wire-hit', d, 'data-to-node': edge.to.node, 'data-to-port': edge.to.port });
    wires.append(path, hit);
  }
  for (const { edge, points, label } of routed.routes) {
    if (!points.length) continue;
    const path = svg(doc, 'path', { class: 'pipeline-route', d: orthogonalPath(points), 'data-route': `${edge.from.node}>${edge.to.node}`, 'marker-end': 'url(#pipeline-arrow)' });
    path.append(svg(doc, 'title', {}, `${edge.from.node} → ${edge.to.node} (${edge.label})`));
    wires.append(path);
    if (label) wires.append(svg(doc, 'text', { class: 'pipeline-route-label', x: label.x, y: label.y }, edge.label));
  }
  const defs = svg(doc, 'defs');
  const marker = svg(doc, 'marker', { id: 'pipeline-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
  marker.append(svg(doc, 'path', { d: 'M 0 0 L 10 5 L 0 10 z', class: 'pipeline-route-arrow' }));
  defs.append(marker);
  surface.prepend(defs);

  for (const [node, at] of positions) {
    const isInputs = node === INPUTS_NODE;
    const segment = isInputs ? null : model.segments[node];
    const size = nodeSize(model, schema, node);
    const found = byNode.get(isInputs ? '' : node) || [];
    const step = !isInputs && stepStates?.get?.(node);
    const classes = ['pipeline-node'];
    if (isInputs) classes.push('is-inputs');
    else classes.push(`type-${String(segment?.type || 'unknown').replace(/[^a-z0-9_]/gi, '')}`);
    if (selection?.segment === node) classes.push('is-selected');
    if (!isInputs && found.length) classes.push('has-problems');
    if (step && RUN_STATE_CLASSES.includes(step.state)) classes.push(`is-state-${step.state}`);
    const group = svg(doc, 'g', { class: classes.join(' '), transform: `translate(${at[0]} ${at[1]})`, 'data-node': node, tabindex: 0 });
    group.append(svg(doc, 'rect', { class: 'pipeline-node-box', width: size.width, height: size.height, rx: 8 }));
    group.append(svg(doc, 'text', { class: 'pipeline-node-title', x: 12, y: 18 }, isInputs ? 'Pipeline inputs' : node));
    const sub = isInputs ? '' : String(segment?.type || '?').replace('_', ' ');
    const stepLine = step ? ` · ${step.label || step.state}${step.attempt > 1 ? ` (attempt ${step.attempt})` : ''}` : '';
    if (sub || stepLine) group.append(svg(doc, 'text', { class: 'pipeline-node-type', x: 12, y: 33 }, `${sub}${stepLine}`));
    if (!isInputs && found.length) {
      const badge = svg(doc, 'g', { class: 'pipeline-node-problems', transform: `translate(${size.width - 14} 14)` });
      badge.append(svg(doc, 'circle', { r: 9 }), svg(doc, 'text', { 'text-anchor': 'middle', y: 4 }, String(found.length)));
      badge.append(svg(doc, 'title', {}, found.map((problem) => `${problem.line ? `line ${problem.line}: ` : ''}${problem.message}`).join('\n')));
      group.append(badge);
    }
    nodes.append(group);
  }
  // Ports above the cards, so a wire can end on any of them.
  const ports = svg(doc, 'g', { class: 'pipeline-ports' });
  for (const [node, at] of positions) {
    const { inputs, outputs } = nodePorts(model, schema, node);
    inputs.forEach((port, index) => ports.append(portDot(doc, { node, port, side: 'in', at, index })));
    outputs.forEach((port, index) => ports.append(portDot(doc, { node, port, side: 'out', at, index })));
  }
  viewport.append(ports);
  // SVG has no `hidden`: the wire being drawn shows by its display attribute.
  viewport.append(svg(doc, 'path', { class: 'pipeline-wire is-drawing', d: '', display: 'none' }));

  const tools = el(doc, 'div', 'pipeline-canvas-tools');
  for (const [action, text, label] of [['zoom-in', '+', 'Zoom in'], ['zoom-out', '−', 'Zoom out'], ['fit', '⤢', 'Fit to the screen']]) {
    const button = el(doc, 'button', 'pipeline-canvas-tool', text);
    button.type = 'button';
    button.dataset.canvasAction = action;
    button.title = label;
    button.setAttribute('aria-label', label);
    tools.append(button);
  }
  if (arrange && !readOnly && positions.size) {
    const button = el(doc, 'button', 'pipeline-canvas-tool is-wide', 'Arrange');
    button.type = 'button';
    button.dataset.canvasAction = 'arrange';
    button.title = 'Arrange the segments in columns, close together (each press tries another order)';
    const again = el(doc, 'button', 'pipeline-canvas-tool is-wide', 'Arrange+');
    again.type = 'button';
    again.dataset.canvasAction = 'arrange-plus';
    again.title = 'Arrange the segments so that the lines run clear of them (each press tries another placement)';
    tools.append(button, again);
  }
  if (!readOnly && selection?.wire) {
    const remove = el(doc, 'button', 'pipeline-canvas-tool is-wide', 'Remove wire');
    remove.type = 'button';
    remove.dataset.canvasAction = 'remove-wire';
    tools.append(remove);
  }
  root.append(tools);
  if (readOnlyNote) root.append(el(doc, 'p', 'pipeline-canvas-note', readOnlyNote));
  if (!positions.size) root.append(el(doc, 'p', 'pipeline-canvas-empty', readOnly ? 'No segments yet.' : 'No segments yet: add one from the palette.'));
  return root;
}

/** A small icon beside each palette entry; an unknown type gets a plain square. */
export const PALETTE_ICONS = Object.freeze({
  agent: '🤖', script: '📜', image: '🖼️', audio: '🔊', check: '✅', owner_gate: '🙋',
  branch: '🔀', http: '🌐', fanout: '🔁', join: '🔗', pipeline: '🧩', wait_control: '🚦',
  resources: '📊', pick: '🎯',
});

/** The palette: one entry per segment type; a tap adds one, a drag places it. */
export function renderPalette(doc, schema, { disabled = false } = {}) {
  const root = el(doc, 'div', 'pipeline-palette');
  root.setAttribute('role', 'toolbar');
  root.setAttribute('aria-label', 'Add a segment');
  for (const type of schema?.segmentTypes || []) {
    const button = el(doc, 'button', `pipeline-palette-item type-${type}`);
    const icon = el(doc, 'span', 'pipeline-palette-icon', PALETTE_ICONS[type] || '▫️');
    icon.setAttribute('aria-hidden', 'true');
    button.append(icon, el(doc, 'span', 'pipeline-palette-label', type.replace('_', ' ')));
    button.type = 'button';
    button.dataset.segmentType = type;
    const help = segmentHelp(type);
    button.title = `${help ? `${help}\n` : ''}Add a ${type.replace('_', ' ')} segment (tap, or drag onto the canvas)`;
    button.disabled = disabled;
    root.append(button);
  }
  return root;
}

/**
 * Binds the pointer on a rendered editor (`host` holds the palette and the
 * canvas; bound once, it survives re-renders). `state()` answers { view,
 * readOnly, positionOf(node) } for the canvas shown now.
 *
 * handlers: onView(view), onSelect(selection), onMove(node, [x, y]),
 * onConnect(from, to), onDisconnect(node, port), onAdd(type, [x, y] | null),
 * onArrange(), onArrangePlus()
 */
export function bindCanvas(host, state, handlers) {
  let gesture = null;

  const canvas = () => host.querySelector('.pipeline-canvas');
  const surface = () => host.querySelector('.pipeline-canvas-svg');
  const viewport = () => host.querySelector('.pipeline-viewport');
  const local = (event) => {
    const rect = surface().getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };
  const toCanvas = (event) => {
    const [px, py] = local(event);
    const { view } = state();
    return [(px - view.x) / view.k, (py - view.y) / view.k];
  };
  const applyView = (view) => viewport()?.setAttribute('transform', `translate(${view.x} ${view.y}) scale(${view.k})`);

  host.addEventListener('pointerdown', (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const { readOnly, view } = state();
    const paletteItem = target.closest('.pipeline-palette-item');
    if (paletteItem && !paletteItem.disabled && !readOnly) {
      gesture = { kind: 'place', type: paletteItem.dataset.segmentType, x0: event.clientX, y0: event.clientY };
      return;
    }
    if (!target.closest('.pipeline-canvas-svg')) return;
    const port = target.closest('.pipeline-port-hit, .pipeline-port');
    if (port && port.dataset.side === 'out' && !readOnly) {
      event.preventDefault();
      gesture = { kind: 'wire', from: { node: port.dataset.node, port: port.dataset.port }, x0: event.clientX, y0: event.clientY, start: [Number(port.getAttribute('cx')), Number(port.getAttribute('cy'))] };
      surface().setPointerCapture?.(event.pointerId);
      return;
    }
    const wire = target.closest('.pipeline-wire-hit, .pipeline-wire');
    if (wire && wire.dataset.toNode) {
      gesture = { kind: 'click-wire', wire: { node: wire.dataset.toNode, port: wire.dataset.toPort }, x0: event.clientX, y0: event.clientY };
      return;
    }
    const node = target.closest('.pipeline-node');
    if (node) {
      event.preventDefault();
      const id = node.dataset.node;
      gesture = { kind: 'node', node: id, element: node, x0: event.clientX, y0: event.clientY, at: state().positionOf(id), moved: false };
      surface().setPointerCapture?.(event.pointerId);
      return;
    }
    gesture = { kind: 'pan', x0: event.clientX, y0: event.clientY, view: { ...view }, moved: false };
    surface().setPointerCapture?.(event.pointerId);
  });

  host.addEventListener('pointermove', (event) => {
    if (!gesture) return;
    const dx = event.clientX - gesture.x0;
    const dy = event.clientY - gesture.y0;
    const far = Math.abs(dx) > CLICK_SLOP || Math.abs(dy) > CLICK_SLOP;
    const { view, readOnly } = state();
    if (gesture.kind === 'pan') {
      if (!far && !gesture.moved) return;
      gesture.moved = true;
      gesture.now = { x: gesture.view.x + dx, y: gesture.view.y + dy, k: gesture.view.k };
      applyView(gesture.now);
    } else if (gesture.kind === 'node' && !readOnly && gesture.at) {
      if (!far && !gesture.moved) return;
      gesture.moved = true;
      gesture.to = [Math.round(gesture.at[0] + dx / view.k), Math.round(gesture.at[1] + dy / view.k)];
      gesture.element.setAttribute('transform', `translate(${gesture.to[0]} ${gesture.to[1]})`);
      // Its ports go along; the wires follow once it is let go (a new render).
      const shift = `translate(${gesture.to[0] - gesture.at[0]} ${gesture.to[1] - gesture.at[1]})`;
      for (const ports of host.querySelectorAll('.pipeline-port-group')) {
        if (ports.dataset.node === gesture.node) ports.setAttribute('transform', shift);
      }
    } else if (gesture.kind === 'wire') {
      const drawing = host.querySelector('.pipeline-wire.is-drawing');
      if (!drawing) return;
      drawing.removeAttribute('display');
      drawing.setAttribute('d', wirePath(gesture.start, toCanvas(event)));
    }
  });

  const finish = (event) => {
    const done = gesture;
    gesture = null;
    if (!done) return;
    host.querySelector('.pipeline-wire.is-drawing')?.setAttribute('display', 'none');
    const far = Math.abs(event.clientX - done.x0) > CLICK_SLOP || Math.abs(event.clientY - done.y0) > CLICK_SLOP;
    if (done.kind === 'pan') {
      if (done.moved && done.now) handlers.onView(done.now);
      else if (event.type === 'pointerup') handlers.onSelect(null);
    } else if (done.kind === 'node') {
      if (done.moved && done.to) handlers.onMove(done.node, done.to);
      else if (event.type === 'pointerup') handlers.onSelect(done.node === INPUTS_NODE ? null : { segment: done.node });
    } else if (done.kind === 'click-wire') {
      if (!far && event.type === 'pointerup') handlers.onSelect({ wire: done.wire });
    } else if (done.kind === 'wire' && event.type === 'pointerup') {
      // Where the pointer is let go: an input port, else a segment's card.
      const under = event.target instanceof Element && event.target.closest('.pipeline-canvas-svg')
        ? (host.ownerDocument.elementFromPoint?.(event.clientX, event.clientY) || event.target)
        : null;
      const port = under?.closest?.('.pipeline-port-hit.is-in, .pipeline-port.is-in');
      const node = port ? null : under?.closest?.('.pipeline-node');
      if (port) handlers.onConnect(done.from, { node: port.dataset.node, port: port.dataset.port });
      else if (node && node.dataset.node !== INPUTS_NODE) handlers.onConnect(done.from, { node: node.dataset.node });
    } else if (done.kind === 'place' && event.type === 'pointerup') {
      const over = surface() && host.ownerDocument.elementFromPoint?.(event.clientX, event.clientY)?.closest?.('.pipeline-canvas-svg');
      if (far && over) handlers.onAdd(done.type, toCanvas(event).map((n) => n - 20));
      else if (!far) handlers.onAdd(done.type, null);
    }
  };
  host.addEventListener('pointerup', finish);
  host.addEventListener('pointercancel', finish);

  host.addEventListener('wheel', (event) => {
    if (!(event.target instanceof Element) || !event.target.closest('.pipeline-canvas-svg')) return;
    event.preventDefault();
    const [px, py] = local(event);
    handlers.onView(zoomAt(state().view, event.deltaY < 0 ? ZOOM_LIMITS.step : 1 / ZOOM_LIMITS.step, px, py));
  }, { passive: false });

  host.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-canvas-action]') : null;
    if (!button || !canvas()?.contains(button)) return;
    event.preventDefault();
    const { view } = state();
    const rect = surface().getBoundingClientRect();
    const action = button.dataset.canvasAction;
    if (action === 'zoom-in') handlers.onView(zoomAt(view, ZOOM_LIMITS.step, rect.width / 2, rect.height / 2));
    else if (action === 'zoom-out') handlers.onView(zoomAt(view, 1 / ZOOM_LIMITS.step, rect.width / 2, rect.height / 2));
    else if (action === 'fit') handlers.onFit?.(rect.width, rect.height);
    else if (action === 'remove-wire') handlers.onRemoveSelectedWire?.();
    else if (action === 'arrange') handlers.onArrange?.();
    else if (action === 'arrange-plus') handlers.onArrangePlus?.();
  });

  // Keyboard: Enter or Space on a focused card selects it.
  host.addEventListener('keydown', (event) => {
    const node = event.target instanceof Element ? event.target.closest('.pipeline-node') : null;
    if (!node || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    handlers.onSelect(node.dataset.node === INPUTS_NODE ? null : { segment: node.dataset.node });
  });
}

/** The canvas's look; pipelines-ui.js adds it to the page once. */
export const PIPELINE_CANVAS_CSS = `
  .pipeline-canvas { position: relative; min-height: calc(320px * var(--ui-scale)); height: 100%; border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); overflow: hidden; touch-action: none; }
  .pipeline-canvas-svg { display: block; width: 100%; height: 100%; min-height: calc(320px * var(--ui-scale)); cursor: grab; user-select: none; }
  .pipeline-canvas.is-read-only .pipeline-node { cursor: pointer; }
  .pipeline-node { cursor: move; }
  .pipeline-node-box { fill: var(--bg); stroke: var(--border); stroke-width: 1.5; }
  .pipeline-node.is-inputs .pipeline-node-box { fill: var(--bg3); stroke-dasharray: 4 3; }
  .pipeline-node.is-selected .pipeline-node-box { stroke: var(--accent); stroke-width: 2.5; }
  .pipeline-node.has-problems .pipeline-node-box { stroke: var(--warn); }
  .pipeline-node:focus-visible { outline: none; }
  .pipeline-node:focus-visible .pipeline-node-box { stroke: var(--accent); stroke-dasharray: 3 2; }
  .pipeline-node-title { fill: var(--text); font-size: 13px; font-weight: 600; }
  .pipeline-node-type { fill: var(--muted); font-size: 11px; }
  .pipeline-node-problems circle { fill: var(--warn); }
  .pipeline-node-problems text { fill: var(--bg); font-size: 11px; font-weight: 700; }
  .pipeline-node.is-state-running .pipeline-node-box { stroke: var(--accent); stroke-width: 2.5; }
  .pipeline-node.is-state-succeeded .pipeline-node-box { stroke: #3a9d5d; }
  .pipeline-node.is-state-failed .pipeline-node-box { stroke: #d0453b; }
  .pipeline-node.is-state-held .pipeline-node-box { stroke: var(--warn); stroke-width: 3; }
  .pipeline-node.is-state-waiting .pipeline-node-box, .pipeline-node.is-state-ready .pipeline-node-box { stroke-dasharray: 6 4; }
  .pipeline-node.is-state-skipped, .pipeline-node.is-state-cancelled, .pipeline-node.is-state-superseded { opacity: 0.55; }
  .pipeline-node.type-owner_gate.is-state-held .pipeline-node-box { animation: pipeline-gate-glow 1.6s ease-in-out infinite; }
  @keyframes pipeline-gate-glow { 50% { filter: drop-shadow(0 0 6px var(--warn)); } }
  .pipeline-port { stroke: var(--bg); stroke-width: 1.5; fill: var(--muted); cursor: crosshair; }
  .pipeline-port-hit { fill: transparent; cursor: crosshair; }
  .pipeline-port-hit.is-in { cursor: default; }
  .pipeline-port-label { fill: var(--muted); font-size: 11px; pointer-events: none; }
  .pipeline-port.type-text { fill: #6c8ebf; }
  .pipeline-port.type-number { fill: #d79b00; }
  .pipeline-port.type-boolean { fill: #9673a6; }
  .pipeline-port.type-json { fill: #b85450; }
  .pipeline-port.type-file { fill: #82b366; }
  .pipeline-port.type-image { fill: #3fa7a3; }
  .pipeline-port.type-model3d { fill: #c27ba0; }
  .pipeline-port.type-audio { fill: #a0a03c; }
  .pipeline-port.type-video { fill: #e07b39; }
  .pipeline-port.type-folder { fill: #8d6e63; }
  .pipeline-port.type-list { fill: #5c6bc0; }
  .pipeline-wire { fill: none; stroke: var(--muted); stroke-width: 2; pointer-events: none; }
  .pipeline-wire.is-selected { stroke: var(--accent); stroke-width: 3; }
  .pipeline-wire.is-drawing { stroke: var(--accent); stroke-dasharray: 6 4; }
  .pipeline-wire.is-active { stroke: var(--accent); stroke-dasharray: 8 6; animation: pipeline-flow 0.8s linear infinite; }
  @keyframes pipeline-flow { to { stroke-dashoffset: -14; } }
  .pipeline-wire-hit { fill: none; stroke: transparent; stroke-width: 14; cursor: pointer; }
  .pipeline-route { fill: none; stroke: var(--muted); stroke-width: 1.5; stroke-dasharray: 5 4; pointer-events: none; }
  .pipeline-route-arrow { fill: var(--muted); }
  .pipeline-route-label { fill: var(--muted); font-size: 11px; pointer-events: none; paint-order: stroke; stroke: var(--bg2); stroke-width: 4px; stroke-linejoin: round; }
  .pipeline-fanout-frame { fill: var(--bg3); fill-opacity: 0.5; stroke: var(--muted); stroke-width: 1.5; stroke-dasharray: 8 4; pointer-events: none; }
  .pipeline-fanout-label { fill: var(--muted); font-size: 12px; font-weight: 600; pointer-events: none; }
  .pipeline-canvas-tools { position: absolute; right: calc(8px * var(--ui-scale)); top: calc(8px * var(--ui-scale)); display: flex; gap: calc(4px * var(--ui-scale)); }
  .pipeline-canvas-tool { min-width: 36px; min-height: 36px; border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); background: var(--bg); color: var(--text); cursor: pointer; }
  .pipeline-canvas-tool.is-wide { padding: 0 calc(8px * var(--ui-scale)); }
  .pipeline-canvas-note, .pipeline-canvas-empty { position: absolute; left: calc(10px * var(--ui-scale)); bottom: calc(6px * var(--ui-scale)); margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); pointer-events: none; }
  .pipeline-canvas-empty { top: 45%; bottom: auto; left: 0; right: 0; text-align: center; }
  .pipeline-palette { display: flex; flex-wrap: wrap; gap: calc(4px * var(--ui-scale)); }
  .pipeline-palette-item { min-height: 36px; padding: 0 calc(10px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px; background: var(--bg2); color: var(--text); cursor: grab; touch-action: none; }
  .pipeline-palette-item:disabled { opacity: 0.5; cursor: default; }
  .pipeline-palette-item { display: inline-flex; align-items: center; gap: calc(5px * var(--ui-scale)); white-space: nowrap; flex: 0 0 auto; }
  .pipeline-palette-icon { font-size: 0.95em; line-height: 1; }
  @media (max-width: 760px) {
    /* One row that scrolls sideways; a sideways swipe scrolls, a drag down still places. */
    .pipeline-palette { flex-wrap: nowrap; overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: none; padding-bottom: 2px; }
    .pipeline-palette::-webkit-scrollbar { display: none; }
    .pipeline-palette-item { touch-action: pan-x; }
  }
`;
