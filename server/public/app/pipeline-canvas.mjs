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
//
// Hover card: bindHoverCard shows a card beside the segment under the mouse
// (after a short delay), the focused one (keyboard) or the one tapped (touch,
// pinned until a tap on the background): its name, type, what it runs on,
// its ports and where they are wired from, its problems and, in a run, its
// step. segmentCardFacts gathers that; the caller adds the step.

import { t } from './i18n-core.mjs';
import { segmentHelp, segmentTypeLabel } from './pipeline-help.mjs';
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

// common.sep.*: a language sets its own list, clause and label punctuation
// ('{a}、{b}'); the English stays RC3's ', ', '; ' and ': '.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');
const sepLabel = (label, value) => t('common.sep.label', '{label}: {value}', { label, value });

export { nodePorts, nodeSize };

const SVG_NS = 'http://www.w3.org/2000/svg';

// Segment look: how each segment type looks on the canvas and in the palette: an icon
// (16 × 16 stroke paths, drawn here, no icon set) and a colour token
// `--seg-<type>` for the dark and the light theme. The tokens reach the
// canvas through SEGMENT_LOOK_CSS; a card or a wire takes its type's colour
// as `--seg`.
//
// Every colour keeps at least 4.5:1 against the card's background in its
// theme (#0d1117 dark, #ffffff light): the icons and the bright active path
// stay readable, and the title text is var(--text) anyway. The control-flow
// types share the orange family and the gates the amber one; the icon tells
// them apart.

const CIRCLE = 'M8 1.8a6.2 6.2 0 1 0 0 12.4a6.2 6.2 0 1 0 0-12.4';

/** type → { icon: path data in a 16 × 16 box, dark, light }. */
export const SEGMENT_LOOK = Object.freeze({
  agent: { icon: 'M3 5.5h10v7.5H3z M8 2.5v3 M5.5 9h1.2 M9.3 9h1.2 M1.5 8.5v2 M14.5 8.5v2', dark: '#58a6ff', light: '#0969da' },
  script: { icon: 'M5 4L1.5 8L5 12 M11 4l3.5 4L11 12 M9.2 2.8L6.8 13.2', dark: '#bc8cff', light: '#8250df' },
  image: { icon: 'M2 3h12v10H2z M2 11l3.8-3.8l3 3l2-2l3.2 3.2 M10.6 5.8h.1', dark: '#e879f9', light: '#a21caf' },
  audio: { icon: 'M2 6h2.8L8.5 3v10L4.8 10H2z M10.8 5.6a3.4 3.4 0 0 1 0 4.8 M12.8 3.6a6.2 6.2 0 0 1 0 8.8', dark: '#f778ba', light: '#bf3989' },
  check: { icon: `${CIRCLE} M5 8.2l2.1 2.1l4-4.4`, dark: '#3fb950', light: '#1a7f37' },
  owner_gate: { icon: 'M8 2.2a2.6 2.6 0 1 0 0 5.2a2.6 2.6 0 1 0 0-5.2 M2.8 14c0-3 2.3-4.6 5.2-4.6s5.2 1.6 5.2 4.6', dark: '#e3b341', light: '#7d5600' },
  maintainer_gate: { icon: 'M8 1.5l5.5 2v4.2c0 3.4-2.4 5.8-5.5 6.8c-3.1-1-5.5-3.4-5.5-6.8V3.5z M5.4 8l1.9 1.9l3.3-3.6', dark: '#f2cc60', light: '#6b4a00' },
  branch: { icon: 'M4.5 2v12 M11.5 2v3 M11.5 5c0 4-7 3-7 7 M4.5 2h.1', dark: '#f0883e', light: '#bc4c00' },
  http: { icon: `${CIRCLE} M1.8 8h12.4 M8 1.8c2.2 2.2 2.2 10.2 0 12.4 M8 1.8c-2.2 2.2-2.2 10.2 0 12.4`, dark: '#39c5cf', light: '#0a7d86' },
  fanout: { icon: 'M1.5 8h4 M5.5 8l7.5-5 M5.5 8H13 M5.5 8l7.5 5 M11 2.5l2 .5l-.6 2 M11 15.5l2-.5l-.6-2', dark: '#ffb77c', light: '#953800' },
  join: { icon: 'M2.5 3l7.5 5 M2.5 8H10 M2.5 13l7.5-5 M10 8h4.5 M12.5 6l2 2l-2 2', dark: '#e0a46b', light: '#8a4b14' },
  pipeline: { icon: 'M1.8 3.5h5.4v4.2H1.8z M8.8 8.3h5.4v4.2H8.8z M7.2 5.6h3.4v2.7', dark: '#7ee2b8', light: '#0f7a55' },
  wait_control: { icon: 'M4 2h8 M4 14h8 M5 2c0 4 6 4 6 6s-6 2-6 6 M11 2c0 4-6 4-6 6s6 2 6 6', dark: '#a5b4c4', light: '#57606a' },
  resources: { icon: 'M3.5 13V8.5 M8 13V3 M12.5 13V6 M1.5 13.8h13', dark: '#c4a484', light: '#7a5230' },
  pick: { icon: `${CIRCLE} M8 5a3 3 0 1 0 0 6a3 3 0 1 0 0-6 M8 7.6v.8`, dark: '#ff9f6b', light: '#a8430b' },
  relay_hold: { icon: 'M5.5 3v10 M10.5 3v10 M2 14.2h12', dark: '#d2a8ff', light: '#6639ba' },
  relay_reboot: { icon: 'M8 1.8v5.4 M4.6 4a5.6 5.6 0 1 0 6.8 0', dark: '#ff7b72', light: '#cf222e' },
});

/** An unknown type: a plain square in the muted colour. */
export const UNKNOWN_LOOK = Object.freeze({ icon: 'M3 3h10v10H3z', dark: '#8b949e', light: '#656d76' });

/** The look of `type` (an unknown one gets UNKNOWN_LOOK). */
export function segmentLook(type) {
  return Object.hasOwn(SEGMENT_LOOK, type) ? SEGMENT_LOOK[type] : UNKNOWN_LOOK;
}

/** A CSS-safe form of a type name. */
export const typeClass = (type) => String(type || 'unknown').replace(/[^a-z0-9_]/gi, '');

/** The colour of `type` as a CSS value: its token (an unknown type the muted colour). */
export function segmentColour(type) {
  return Object.hasOwn(SEGMENT_LOOK, type) ? `var(--seg-${type})` : 'var(--muted)';
}

/**
 * The type's icon as an SVG `<g>` (canvas) or, with `standalone`, a small
 * `<svg>` (palette, hover card): stroke paths in `currentColor` or --seg.
 */
export function segmentIcon(doc, type, { size = 16, x = 0, y = 0, standalone = false } = {}) {
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', segmentLook(type).icon);
  if (standalone) {
    const root = doc.createElementNS(SVG_NS, 'svg');
    root.setAttribute('class', `pipeline-type-icon type-${typeClass(type)}`);
    root.setAttribute('viewBox', '0 0 16 16');
    root.setAttribute('width', String(size));
    root.setAttribute('height', String(size));
    root.setAttribute('aria-hidden', 'true');
    root.setAttribute('focusable', 'false');
    root.append(path);
    return root;
  }
  const group = doc.createElementNS(SVG_NS, 'g');
  group.setAttribute('class', 'pipeline-node-icon');
  group.setAttribute('transform', `translate(${x} ${y}) scale(${size / 16})`);
  group.setAttribute('aria-hidden', 'true');
  group.append(path);
  return group;
}

const tokens = (theme) => Object.entries(SEGMENT_LOOK).map(([type, look]) => `--seg-${type}: ${look[theme]};`).join(' ');

/** The tokens per theme, and `--seg` per type on cards, palette entries and icons. */
export const SEGMENT_LOOK_CSS = `
  .pipeline-canvas, .pipeline-palette, .pipeline-hover-card { ${tokens('dark')} }
  :root[data-theme="light"] .pipeline-canvas, :root[data-theme="light"] .pipeline-palette, :root[data-theme="light"] .pipeline-hover-card { ${tokens('light')} }
${Object.keys(SEGMENT_LOOK).map((type) => `  .pipeline-node.type-${type}, .pipeline-palette-item.type-${type}, .pipeline-type-icon.type-${type}, .pipeline-hover-card.type-${type} { --seg: var(--seg-${type}); }`).join('\n')}
  .pipeline-type-icon { fill: none; stroke: var(--seg, var(--muted)); stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; flex: 0 0 auto; }
`;

export const CANVAS_GEOMETRY = NODE_GEOMETRY;
export const ZOOM_LIMITS = Object.freeze({ min: 0.1, max: 2.5, step: 1.2 });
// Below these scales the canvas drops detail: port and route labels (far),
// then the port dots (tiny). The hover card still has all of it.
export const ZOOM_FAR = 0.45;
export const ZOOM_TINY = 0.2;
const TITLE_PX = 13;

/**
 * A line's width in canvas units at scale `k`: on the screen 2 px at k 1 and
 * above, thinner further out (2·k^0.6, at least 0.6 px).
 */
export function lineWidth(k) {
  const scale = Number(k) > 0 ? Number(k) : 1;
  const screen = Math.max(0.6, 2 * Math.min(1, scale) ** 0.6);
  return screen / scale;
}

/**
 * How much larger than 13 canvas units a card's title is at scale `k`: 1 up
 * close, up to 2.6 far out (a title stays about 10 px on the screen down to 30 %).
 */
export function titleScale(k) {
  const scale = Number(k) > 0 ? Number(k) : 1;
  return Math.min(2.6, Math.max(1, 0.8 / scale));
}

/** `text` cut with "…" to what fits `width` canvas units at `fontSize` (an estimate by characters). */
export function fitTitle(text, width, fontSize) {
  const value = String(text ?? '');
  const room = Math.max(3, Math.floor(width / (0.58 * fontSize)));
  return value.length <= room ? value : `${value.slice(0, room - 1)}…`;
}

const round = (value) => Math.round(value * 1000) / 1000;
export const RUN_STATE_CLASSES = Object.freeze(['waiting', 'ready', 'running', 'succeeded', 'failed', 'skipped', 'held', 'cancelled', 'superseded']);
// The marks of a step's state on its card: failed, held and done.
const STATE_MARKS = Object.freeze({
  failed: { glyph: '✕', text: () => t('pipelineEditor.mark.failed', 'failed') },
  held: { glyph: '⏸', text: () => t('common.state.held', 'held') },
  succeeded: { glyph: '✓', text: () => t('pipelineEditor.mark.done', 'done') },
});
const RUNNING_MARK = Object.freeze({ glyph: '▶', text: () => t('common.state.running', 'running') });
// A pointer that moved less than this between down and up is a click.
const CLICK_SLOP = 4;

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const problemLine = (problem) => (problem.line
  ? t('pipelineEditor.problem.atLine', 'line {line}: {message}', { line: problem.line, message: problem.message })
  : problem.message);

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

/**
 * The view that shows every node: { x, y, k } for a canvas of `width` ×
 * `height` pixels. `tools`: { width, height } in pixels, the tool buttons in
 * the top right corner; the nodes keep clear of them, below them or to their
 * left, whichever leaves the larger zoom.
 */
export function fitView(boxes, width, height, { tools = null } = {}) {
  if (!boxes.length || !(width > 0) || !(height > 0)) return { x: 0, y: 0, k: 1 };
  const left = Math.min(...boxes.map((box) => box.x)) - 30;
  const top = Math.min(...boxes.map((box) => box.y)) - 30;
  const right = Math.max(...boxes.map((box) => box.x + box.width)) + 30;
  const bottom = Math.max(...boxes.map((box) => box.y + box.height)) + 30;
  const zoom = (w, h) => Math.min(ZOOM_LIMITS.max, Math.max(ZOOM_LIMITS.min, Math.min(w / (right - left), h / (bottom - top), 1)));
  let k = zoom(width, height);
  let below = 0;
  const [toolsW, toolsH] = [Number(tools?.width) || 0, Number(tools?.height) || 0];
  // In the corner only when the drawing reaches under the buttons.
  if (toolsW > 0 && toolsH > 0 && (right - left) * k > width - toolsW) {
    const beside = zoom(width - toolsW, height);
    const under = zoom(width, height - toolsH);
    if (under > beside) below = toolsH;
    k = Math.max(beside, under);
  }
  // `+ 0`: no -0 for a box at the origin.
  return { x: Math.round(-left * k) + 0, y: Math.round(below - top * k) + 0, k };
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
  const typedName = `${port.name}${port.type ? `: ${portTypeText(port)}` : ''}`;
  const title = port.required === false ? t('pipelineEditor.port.nameOptional', '{name} (optional)', { name: typedName }) : typedName;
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

// The canvas's window button: [action, text, label()] by `windowTool`.
const WINDOW_TOOLS = Object.freeze({
  popout: ['popout', '⧉', () => t('pipelineEditor.canvas.popout', 'Open the canvas in a window of its own')],
  full: ['full-screen', '⛶', () => t('pipelineEditor.canvas.fullScreen', 'Full screen')],
  close: ['close-full-screen', '✕', () => t('pipelineEditor.canvas.closeFullScreen', 'Close the full screen')],
});

/**
 * The canvas for `model`: a `.pipeline-canvas` holding the SVG, its zoom
 * buttons and the read-only note. `view` is { x, y, k }; `selection` null,
 * { segment } or { wire: { node, port } } (the input end of a wire).
 * `arrange` adds the Arrange and Arrange+ buttons (the editor, not read-only).
 * `windowTool` adds one more: 'popout' (the canvas in a window of its own),
 * 'full' (full screen, a phone) or 'close' (out of the full screen).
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
  activePath = null,
  arrange = false,
  windowTool = '',
} = {}) {
  const k = Number(view?.k) > 0 ? Number(view.k) : 1;
  const rootClasses = ['pipeline-canvas'];
  if (readOnly) rootClasses.push('is-read-only');
  if (activePath) rootClasses.push('is-run');
  if (k < ZOOM_FAR) rootClasses.push('zoom-far');
  if (k < ZOOM_TINY) rootClasses.push('zoom-tiny');
  const root = el(doc, 'div', rootClasses.join(' '));
  const scaleTitle = titleScale(k);
  const titleSize = TITLE_PX * scaleTitle;
  // Lines and titles follow the zoom: every zoom paints the canvas again.
  root.setAttribute('style', `--line-w: ${round(lineWidth(k))}px; --line-s: ${round(lineWidth(k) / 2)}; --title-size: ${round(titleSize)}px`);
  const surface = svg(doc, 'svg', { class: 'pipeline-canvas-svg', role: 'img', 'aria-label': t('pipelineEditor.canvas.label', 'Pipeline canvas') });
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
    const text = `${t('pipelineEditor.canvas.fanout', 'fan-out {fanout}', { fanout })}${progress ? ` · ${progress}` : ''}`;
    const frame = svg(doc, 'g', { class: 'pipeline-fanout', 'data-fanout': fanout });
    const rect = svg(doc, 'rect', { class: 'pipeline-fanout-frame', x: left, y: top, width: right - left, height: bottom - top, rx: 12 });
    rect.append(svg(doc, 'title', {}, sepLabel(text, sepList(members))));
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
    const fromType = edge.from.node === INPUTS_NODE ? null : model.segments?.[edge.from.node]?.type;
    const path = svg(doc, 'path', {
      class: `pipeline-wire${selected ? ' is-selected' : ''}${activeWires?.has?.(key) ? ' is-active' : ''}${activePath?.wires?.has?.(key) ? ' is-on-path' : ''}`,
      d,
      style: `--seg: ${fromType ? segmentColour(fromType) : 'var(--accent)'}`,
      'data-wire': key, 'data-to-node': edge.to.node, 'data-to-port': edge.to.port,
    });
    path.append(svg(doc, 'title', {}, `${edge.from.node === INPUTS_NODE ? 'inputs' : edge.from.node}.${edge.from.port} → ${edge.to.node}.${edge.to.port}`));
    // A wide, invisible twin to click on.
    const hit = svg(doc, 'path', { class: 'pipeline-wire-hit', d, 'data-to-node': edge.to.node, 'data-to-port': edge.to.port });
    wires.append(path, hit);
  }
  for (const { edge, points, label } of routed.routes) {
    if (!points.length) continue;
    const routeKey = `${edge.from.node}>${edge.to.node}`;
    const path = svg(doc, 'path', {
      class: `pipeline-route${activePath?.routes?.has?.(routeKey) ? ' is-on-path' : ''}`,
      style: `--seg: ${segmentColour(model.segments?.[edge.from.node]?.type)}`,
      d: orthogonalPath(points), 'data-route': `${edge.from.node}>${edge.to.node}`, 'marker-end': 'url(#pipeline-arrow)' });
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
    else classes.push(`type-${typeClass(segment?.type)}`);
    if (selection?.segment === node) classes.push('is-selected');
    if (!isInputs && found.length) classes.push('has-problems');
    if (step && RUN_STATE_CLASSES.includes(step.state)) classes.push(`is-state-${step.state}`);
    if (activePath?.nodes?.has?.(node)) classes.push('is-on-path');
    const group = svg(doc, 'g', { class: classes.join(' '), transform: `translate(${at[0]} ${at[1]})`, 'data-node': node, tabindex: 0 });
    group.append(svg(doc, 'rect', { class: 'pipeline-node-box', width: size.width, height: size.height, rx: 8 }));
    // The type's colour as a band along the top, its icon before the title.
    const w = size.width;
    group.append(svg(doc, 'path', { class: 'pipeline-node-band', d: `M 0 8 A 8 8 0 0 1 8 0 H ${w - 8} A 8 8 0 0 1 ${w} 8 V 5 H 0 Z` }));
    // The icon grows less than the title, so a long name keeps room.
    const iconSize = round(14 * Math.min(scaleTitle, 1.6));
    const iconTop = 10;
    if (!isInputs) group.append(segmentIcon(doc, segment?.type, { size: iconSize, x: 10, y: iconTop }));
    const titleX = isInputs ? 12 : round(10 + iconSize + 6);
    const titleY = round(iconTop + iconSize / 2 + titleSize * 0.35);
    // Below ZOOM_FAR the state line hides: a running card keeps a mark.
    const mark = step && (STATE_MARKS[step.state] || (step.state === 'running' && k < ZOOM_FAR ? RUNNING_MARK : null));
    const badges = (!isInputs && found.length ? 1 : 0) + (mark ? 1 : 0);
    // Badges grow with the title, so a ✕ still shows at Fit.
    const badgeScale = round(Math.min(scaleTitle, 2));
    const badgeStep = 22 * badgeScale;
    const titleText = isInputs ? t('pipelineEditor.canvas.inputs', 'Pipeline inputs') : node;
    const title = svg(doc, 'text', { class: 'pipeline-node-title', x: titleX, y: titleY }, fitTitle(titleText, w - titleX - 8 - badges * badgeStep, titleSize));
    if (title.textContent !== titleText) title.append(svg(doc, 'title', {}, titleText));
    group.append(title);
    const sub = isInputs ? '' : segmentTypeLabel(String(segment?.type || '?'));
    const stepName = step ? String(step.label || step.state) : '';
    const stepLine = step ? ` · ${step.attempt > 1 ? t('pipelineEditor.canvas.stepAttempt', '{step} (attempt {attempt})', { step: stepName, attempt: step.attempt }) : stepName}` : '';
    // The type, state and attempt line, down to the zoom where port labels hide.
    if ((sub || stepLine) && k >= ZOOM_FAR) group.append(svg(doc, 'text', { class: 'pipeline-node-type', x: titleX, y: Math.max(35, Math.round(titleY + 13)) }, `${sub}${stepLine}`));
    let badgeX = round(size.width - 5 - 9 * badgeScale);
    const badgeAt = `translate(${badgeX} ${round(7 + 9 * badgeScale)}) scale(${badgeScale})`;
    if (!isInputs && found.length) {
      const badge = svg(doc, 'g', { class: 'pipeline-node-problems', transform: badgeAt });
      badge.append(svg(doc, 'circle', { r: 9 }), svg(doc, 'text', { 'text-anchor': 'middle', y: 4 }, String(found.length)));
      badge.append(svg(doc, 'title', {}, found.map(problemLine).join('\n')));
      group.append(badge);
      badgeX = round(badgeX - badgeStep);
    }
    // Failed, held and done carry a mark, not only a colour.
    if (mark) {
      const badge = svg(doc, 'g', { class: `pipeline-node-mark is-${step.state}`, transform: `translate(${badgeX} ${round(7 + 9 * badgeScale)}) scale(${badgeScale})` });
      badge.append(svg(doc, 'circle', { r: 9 }), svg(doc, 'text', { 'text-anchor': 'middle', y: 4 }, mark.glyph));
      badge.append(svg(doc, 'title', {}, mark.text()));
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
  const zoomTools = [
    ['zoom-in', '+', t('pipelineEditor.canvas.zoomIn', 'Zoom in')],
    ['zoom-out', '−', t('pipelineEditor.canvas.zoomOut', 'Zoom out')],
    ['fit', '⤢', t('pipelineEditor.canvas.fit', 'Fit to the screen')],
  ];
  for (const [action, text, label] of zoomTools) {
    const button = el(doc, 'button', 'pipeline-canvas-tool', text);
    button.type = 'button';
    button.dataset.canvasAction = action;
    button.title = label;
    button.setAttribute('aria-label', label);
    tools.append(button);
  }
  const windowButton = WINDOW_TOOLS[windowTool];
  if (windowButton) {
    const [action, text, labelOf] = windowButton;
    const label = labelOf();
    const button = el(doc, 'button', 'pipeline-canvas-tool', text);
    button.type = 'button';
    button.dataset.canvasAction = action;
    button.title = label;
    button.setAttribute('aria-label', label);
    tools.append(button);
  }
  if (arrange && !readOnly && positions.size) {
    const button = el(doc, 'button', 'pipeline-canvas-tool is-wide', t('pipelineEditor.canvas.arrange', 'Arrange'));
    button.type = 'button';
    button.dataset.canvasAction = 'arrange';
    button.title = t('pipelineEditor.canvas.arrangeHint', 'Arrange the segments in columns, close together (each press tries another order)');
    const again = el(doc, 'button', 'pipeline-canvas-tool is-wide', t('pipelineEditor.canvas.arrangePlus', 'Arrange+'));
    again.type = 'button';
    again.dataset.canvasAction = 'arrange-plus';
    again.title = t('pipelineEditor.canvas.arrangePlusHint', 'Arrange the segments so that the lines run clear of them (each press tries another placement)');
    tools.append(button, again);
  }
  if (!readOnly && selection?.wire) {
    const remove = el(doc, 'button', 'pipeline-canvas-tool is-wide', t('pipelineEditor.canvas.removeWire', 'Remove wire'));
    remove.type = 'button';
    remove.dataset.canvasAction = 'remove-wire';
    tools.append(remove);
  }
  root.append(tools);
  if (readOnlyNote) root.append(el(doc, 'p', 'pipeline-canvas-note', readOnlyNote));
  if (!positions.size) root.append(el(doc, 'p', 'pipeline-canvas-empty', readOnly
    ? t('pipelineEditor.canvas.empty', 'No segments yet.')
    : t('pipelineEditor.canvas.emptyEdit', 'No segments yet: add one from the palette.')));
  return root;
}

/** The palette: one entry per segment type; a tap adds one, a drag places it. */
export function renderPalette(doc, schema, { disabled = false } = {}) {
  const root = el(doc, 'div', 'pipeline-palette');
  root.setAttribute('role', 'toolbar');
  root.setAttribute('aria-label', t('pipelineEditor.palette.label', 'Add a segment'));
  for (const type of schema?.segmentTypes || []) {
    const button = el(doc, 'button', `pipeline-palette-item type-${type}`);
    const icon = el(doc, 'span', 'pipeline-palette-icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.append(segmentIcon(doc, type, { size: 16, standalone: true }));
    button.append(icon, el(doc, 'span', 'pipeline-palette-label', segmentTypeLabel(type)));
    button.type = 'button';
    button.dataset.segmentType = type;
    const help = segmentHelp(type);
    button.title = `${help ? `${help}\n` : ''}${t('pipelineEditor.palette.add', 'Add a {type} segment (tap, or drag onto the canvas)', { type: segmentTypeLabel(type) })}`;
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
    else if (action === 'popout' || action === 'full-screen' || action === 'close-full-screen') handlers.onWindowTool?.(action);
  });

  // Keyboard: Enter or Space on a focused card selects it.
  host.addEventListener('keydown', (event) => {
    const node = event.target instanceof Element ? event.target.closest('.pipeline-node') : null;
    if (!node || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    handlers.onSelect(node.dataset.node === INPUTS_NODE ? null : { segment: node.dataset.node });
  });
}

// ─── Hover card ──────────────────────────────────────────────────────────────

/** The types that run in a session with an executor (EXECUTOR_SEGMENT_TYPES, shared/pipeline-properties.mjs). */
const EXECUTOR_TYPES = new Set(['agent', 'check', 'image']);
export const HOVER_DELAY_MS = 250;
const words = (value) => (Array.isArray(value) ? value.map(String).join(' ') : String(value ?? '')).trim();
const clip = (text, max = 80) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** What a segment runs on, one line ('' when nothing says). */
function runsOn(model, segment) {
  const type = segment.type;
  if (EXECUTOR_TYPES.has(type)) {
    const own = isMap(segment.executor) ? segment.executor : {};
    const top = isMap(model?.executor) ? model.executor : {};
    const parts = ['provider', 'model', 'effort'].map((key) => words(own[key] ?? top[key])).filter(Boolean);
    if (!parts.length) return t('pipelineEditor.hover.defaultExecutor', 'the default executor');
    const inherited = ['provider', 'model', 'effort'].every((key) => own[key] === undefined);
    const value = parts.join(' · ');
    return inherited ? t('pipelineEditor.hover.inheritedValue', "{value} (the pipeline's)", { value }) : value;
  }
  if (type === 'script') {
    const what = segment.script ? t('pipelineEditor.hover.script', 'script {name}', { name: words(segment.script) }) : clip(words(segment.command));
    return segment.relay ? t('pipelineEditor.hover.onRelay', '{what} on {relay}', { what, relay: words(segment.relay) }) : what;
  }
  if (type === 'pipeline') return segment.pipeline ? t('pipelineEditor.hover.calls', 'calls {pipeline}', { pipeline: words(segment.pipeline) }) : '';
  if (type === 'audio') return `${words(segment.model) || 'gpt-realtime-2.1-mini'} · ${t('pipelineEditor.hover.voice', 'voice {voice}', { voice: words(segment.voice) || 'marin' })}`;
  return '';
}

/**
 * The hover card's facts for `node`, or null when there is no such node:
 * { node, type, title, typeLabel, runs, inputs: [{ name, type, from }],
 * outputs: [{ name, type }], problems: [text], step }. `step` is the run
 * view's { label, attempt, times, wait } (text), else null.
 */
export function segmentCardFacts({ model, schema, node, problems = [], step = null } = {}) {
  const isInputs = node === INPUTS_NODE;
  const segment = isInputs ? null : model?.segments?.[node];
  if (!isInputs && !isMap(segment)) return null;
  const { inputs, outputs } = nodePorts(model || {}, schema, node);
  const sources = new Map();
  for (const edge of edgesOf(model || {})) {
    if (edge.kind === 'wire' && edge.to.node === node) sources.set(edge.to.port, `${edge.from.node === INPUTS_NODE ? 'inputs' : edge.from.node}.${edge.from.port}`);
  }
  const portFacts = (port) => ({ name: port.name, type: port.type ? portTypeText(port) : '', ...(port.required === false ? { optional: true } : {}) });
  const type = isInputs ? '' : String(segment.type || '');
  return {
    node,
    type,
    title: isInputs ? t('pipelineEditor.canvas.inputs', 'Pipeline inputs') : node,
    typeLabel: isInputs ? t('pipelineEditor.hover.inputsType', 'what a run starts with') : ((type && segmentTypeLabel(type)) || t('pipelineEditor.hover.noType', 'no type')),
    runs: isInputs ? '' : runsOn(model, segment),
    inputs: inputs.map((port) => ({ ...portFacts(port), from: sources.get(port.name) || '' })),
    outputs: outputs.map(portFacts),
    problems: (problemsByNode(problems).get(isInputs ? '' : node) || []).map(problemLine),
    step: step && typeof step === 'object' ? step : null,
  };
}

/** The card for `facts`: a `.pipeline-hover-card` (placed by bindHoverCard). */
export function renderHoverCard(doc, facts) {
  const card = el(doc, 'div', `pipeline-hover-card${facts.type ? ` type-${typeClass(facts.type)}` : ' is-inputs'}`);
  card.setAttribute('role', 'tooltip');
  card.id = 'pipeline-hover-card';
  card.dataset.node = facts.node;
  const head = el(doc, 'div', 'pipeline-hover-card-head');
  if (facts.type) head.append(segmentIcon(doc, facts.type, { size: 22, standalone: true }));
  const names = el(doc, 'div', 'pipeline-hover-card-names');
  names.append(el(doc, 'div', 'pipeline-hover-card-name', facts.title), el(doc, 'div', 'pipeline-hover-card-type', facts.typeLabel));
  head.append(names);
  card.append(head);
  if (facts.runs) card.append(el(doc, 'p', 'pipeline-hover-card-runs', facts.runs));
  if (facts.step) {
    const step = el(doc, 'div', `pipeline-hover-card-step${facts.step.state ? ` is-state-${String(facts.step.state).replace(/[^a-z_]/g, '')}` : ''}`);
    step.append(el(doc, 'strong', '', `${facts.step.label || facts.step.state || ''}${Number(facts.step.attempt) > 1 ? ` · ${t('pipelineEditor.hover.attempt', 'attempt {attempt}', { attempt: facts.step.attempt })}` : ''}`));
    if (facts.step.times) step.append(el(doc, 'div', 'pipeline-hover-card-times', facts.step.times));
    if (facts.step.wait) step.append(el(doc, 'div', 'pipeline-hover-card-wait', facts.step.wait));
    card.append(step);
  }
  const list = (heading, ports, line) => {
    if (!ports.length) return;
    const section = el(doc, 'div', 'pipeline-hover-card-ports');
    section.append(el(doc, 'div', 'pipeline-hover-card-heading', heading));
    const items = el(doc, 'ul', '');
    for (const port of ports) items.append(el(doc, 'li', '', line(port)));
    section.append(items);
    card.append(section);
  };
  const typed = (port) => {
    const name = `${port.name}${port.type ? `: ${port.type}` : ''}`;
    return port.optional ? t('pipelineEditor.port.nameOptional', '{name} (optional)', { name }) : name;
  };
  list(t('pipelineEditor.hover.inputs', 'Inputs'), facts.inputs, (port) => `${typed(port)} ← ${port.from || t('pipelineEditor.hover.notWired', 'not wired')}`);
  list(t('pipelineEditor.hover.outputs', 'Outputs'), facts.outputs, typed);
  if (facts.problems.length) {
    const problems = el(doc, 'ul', 'pipeline-hover-card-problems');
    for (const text of facts.problems) problems.append(el(doc, 'li', '', text));
    card.append(problems);
  }
  return card;
}

/**
 * The hover card on the canvas `host` holds (bound once; it survives
 * re-renders, which refresh or close it). `cardFor(node)` answers the facts
 * (segmentCardFacts) or null. Mouse: shows after HOVER_DELAY_MS on a card,
 * goes when the pointer leaves it, presses or scrolls. Keyboard: a focused
 * card shows it, Escape (wherever the focus is) closes it. Touch: a tap pins it, a tap on the
 * background or another tap on the same card closes it. Answers
 * { show(node, element), hide(), node() } for tests and callers.
 */
export function bindHoverCard(host, cardFor) {
  const doc = host.ownerDocument;
  const win = doc.defaultView;
  let shown = null; // { node, element, card, pinned }
  let timer = null;
  let keyboard = false;
  let down = null;

  const nodeElement = (target) => {
    const element = target instanceof win.Element ? target.closest('.pipeline-node') : null;
    return element && host.contains(element) && element.closest('.pipeline-canvas-svg') ? element : null;
  };
  const findNode = (node) => [...host.querySelectorAll('.pipeline-node')].find((element) => element.dataset.node === node) || null;
  const cancel = () => {
    if (timer) win.clearTimeout(timer);
    timer = null;
  };
  const hide = () => {
    cancel();
    if (!shown) return;
    shown.element?.removeAttribute?.('aria-describedby');
    shown.card.remove();
    shown = null;
  };
  const place = (card, element) => {
    const rect = element.getBoundingClientRect();
    const width = card.offsetWidth || 280;
    const height = card.offsetHeight || 160;
    const roomX = win.innerWidth || 1024;
    const roomY = win.innerHeight || 768;
    let left = rect.right + 10;
    if (left + width > roomX - 8) left = rect.left - width - 10;
    left = Math.max(8, Math.min(left, roomX - width - 8));
    const top = Math.max(8, Math.min(rect.top, roomY - height - 8));
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  };
  const show = (node, element, { pinned = false } = {}) => {
    cancel();
    const facts = cardFor(node);
    if (!facts || !element) {
      hide();
      return;
    }
    const card = renderHoverCard(doc, facts);
    if (pinned) card.classList.add('is-pinned');
    if (shown) shown.card.replaceWith(card);
    else doc.body.append(card);
    shown = { node, element, card, pinned };
    element.setAttribute('aria-describedby', card.id);
    place(card, element);
  };
  // A repaint replaced the cards: follow the node to its new card, or close.
  let queued = false;
  const refresh = () => {
    queued = false;
    if (!shown) return;
    if (!shown.element.isConnected) {
      const element = findNode(shown.node);
      if (!element) return hide();
      show(shown.node, element, { pinned: shown.pinned });
    }
  };
  new win.MutationObserver(() => {
    if (shown && !queued) {
      queued = true;
      win.queueMicrotask(refresh);
    }
  }).observe(host, { childList: true, subtree: true });

  host.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch' || down) return;
    const element = nodeElement(event.target);
    if (!element || shown?.pinned) return;
    if (shown?.element === element) return cancel();
    cancel();
    timer = win.setTimeout(() => show(element.dataset.node, element), HOVER_DELAY_MS);
  });
  host.addEventListener('pointerout', (event) => {
    if (event.pointerType === 'touch') return;
    const element = nodeElement(event.target);
    if (!element || element.contains(event.relatedTarget)) return;
    cancel();
    if (shown && !shown.pinned && shown.element === element) hide();
  });
  host.addEventListener('pointerdown', (event) => {
    keyboard = false;
    down = { x: event.clientX, y: event.clientY, type: event.pointerType };
    cancel();
    if (shown && !shown.pinned) hide();
  });
  const up = (event) => {
    const start = down;
    down = null;
    if (!start || event.type !== 'pointerup' || start.type !== 'touch') return;
    if (Math.abs(event.clientX - start.x) > CLICK_SLOP || Math.abs(event.clientY - start.y) > CLICK_SLOP) return;
    if (!(event.target instanceof win.Element) || !event.target.closest('.pipeline-canvas-svg')) return;
    const element = nodeElement(event.target);
    if (!element || (shown?.pinned && shown.node === element.dataset.node)) return hide();
    show(element.dataset.node, element, { pinned: true });
  };
  host.addEventListener('pointerup', up);
  host.addEventListener('pointercancel', up);
  host.addEventListener('wheel', () => {
    cancel();
    if (shown && !shown.pinned) hide();
  }, { passive: true });
  host.addEventListener('keydown', () => { keyboard = true; });
  // Escape closes the card wherever the focus is (a pinned card too).
  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && shown) hide();
  });
  host.addEventListener('focusin', (event) => {
    const element = nodeElement(event.target);
    if (element && keyboard) show(element.dataset.node, element);
  });
  host.addEventListener('focusout', (event) => {
    if (shown && !shown.pinned && shown.element === nodeElement(event.target)) hide();
  });
  return { show: (node, element = findNode(node), options) => show(node, element, options), hide, node: () => shown?.node || null };
}

/** The canvas's look; pipelines-ui.js adds it to the page once. */
export const PIPELINE_CANVAS_CSS = `${SEGMENT_LOOK_CSS}
  .pipeline-canvas { position: relative; min-height: calc(320px * var(--ui-scale)); height: 100%; border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); overflow: hidden; touch-action: none; }
  .pipeline-canvas-svg { display: block; width: 100%; height: 100%; min-height: calc(320px * var(--ui-scale)); cursor: grab; user-select: none; }
  .pipeline-canvas.is-read-only .pipeline-node { cursor: pointer; }
  .pipeline-node { cursor: move; }
  /* The editor: pale cards and lines, tinted by type (--seg, SEGMENT_LOOK above). */
  .pipeline-node { --seg: var(--muted); }
  .pipeline-node-box { fill: color-mix(in srgb, var(--seg) 10%, var(--bg)); stroke: color-mix(in srgb, var(--seg) 45%, var(--border)); stroke-width: 1.5; }
  .pipeline-node-band { fill: color-mix(in srgb, var(--seg) 60%, transparent); pointer-events: none; }
  .pipeline-node-icon { fill: none; stroke: var(--seg); stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
  .pipeline-node.is-inputs .pipeline-node-box { fill: var(--bg3); stroke: var(--border); stroke-dasharray: 4 3; }
  .pipeline-node.is-inputs .pipeline-node-band { display: none; }
  .pipeline-node.is-selected .pipeline-node-box { stroke: var(--accent); stroke-width: 2.5; }
  .pipeline-node.has-problems .pipeline-node-box { stroke: var(--warn); }
  .pipeline-node:focus-visible { outline: none; }
  .pipeline-node:focus-visible .pipeline-node-box { stroke: var(--accent); stroke-dasharray: 3 2; }
  .pipeline-node-title { fill: var(--text); font-size: var(--title-size, 13px); font-weight: 600; }
  .pipeline-node-type { fill: var(--muted); font-size: 11px; }
  .pipeline-node-problems circle { fill: var(--warn); }
  .pipeline-node-problems text, .pipeline-node-mark text { fill: var(--bg); font-size: 11px; font-weight: 700; }
  .pipeline-node-mark circle { fill: var(--muted); }
  .pipeline-node-mark.is-succeeded circle { fill: var(--success); }
  .pipeline-node-mark.is-failed circle { fill: var(--danger); }
  .pipeline-node-mark.is-held circle { fill: var(--warn); }
  .pipeline-node-mark.is-running circle { fill: var(--seg); }
  /* The run viewer: the path the run took is bright, the rest pale. */
  .pipeline-canvas.is-run .pipeline-node:not(.is-on-path) { opacity: 0.4; }
  .pipeline-canvas.is-run .pipeline-node.is-on-path .pipeline-node-box { fill: color-mix(in srgb, var(--seg) 22%, var(--bg)); stroke: var(--seg); stroke-width: 2.5; }
  .pipeline-canvas.is-run .pipeline-node.is-on-path .pipeline-node-band { fill: var(--seg); }
  .pipeline-node.is-state-running .pipeline-node-box { stroke: var(--seg); stroke-width: 3; animation: pipeline-running 1.4s ease-in-out infinite; }
  @keyframes pipeline-running { 50% { stroke-opacity: 0.45; } }
  /* Failed: a red card with a thick border (a check's own icon is a tick), unlike a held one. */
  .pipeline-node.is-state-failed .pipeline-node-box, .pipeline-canvas.is-run .pipeline-node.is-state-failed .pipeline-node-box { fill: color-mix(in srgb, var(--danger) 16%, var(--bg)); stroke: var(--danger); stroke-width: max(4px, calc(var(--line-w, 2px) * 2.5)); }
  .pipeline-canvas.is-run .pipeline-node.is-state-failed .pipeline-node-band { fill: var(--danger); }
  .pipeline-node.is-state-held .pipeline-node-box, .pipeline-canvas.is-run .pipeline-node.is-state-held .pipeline-node-box { stroke: var(--warn); stroke-width: 3; stroke-dasharray: 7 4; }
  .pipeline-node.is-state-waiting .pipeline-node-box, .pipeline-node.is-state-ready .pipeline-node-box { stroke-dasharray: 6 4; }
  .pipeline-node.is-state-skipped, .pipeline-node.is-state-cancelled, .pipeline-node.is-state-superseded { opacity: 0.4; }
  .pipeline-node.is-state-held .pipeline-node-box, .pipeline-node.type-owner_gate.is-state-held .pipeline-node-box, .pipeline-node.type-maintainer_gate.is-state-held .pipeline-node-box { animation: pipeline-gate-glow 1.6s ease-in-out infinite; }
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
  .pipeline-wire { fill: none; stroke: color-mix(in srgb, var(--muted) 60%, var(--bg2)); stroke-width: var(--line-w, 2px); pointer-events: none; }
  .pipeline-wire.is-selected { stroke: var(--accent); stroke-width: calc(var(--line-w, 2px) * 1.6); }
  .pipeline-wire.is-drawing { stroke: var(--accent); stroke-dasharray: 6 4; }
  .pipeline-canvas.is-run .pipeline-wire:not(.is-on-path), .pipeline-canvas.is-run .pipeline-route:not(.is-on-path) { stroke-opacity: 0.45; }
  .pipeline-wire.is-on-path { stroke: var(--seg); stroke-width: calc(var(--line-w, 2px) * 1.6); }
  .pipeline-wire.is-active { stroke: var(--seg, var(--accent)); stroke-width: calc(var(--line-w, 2px) * 1.6); stroke-dasharray: calc(8px * var(--line-s, 1)) calc(6px * var(--line-s, 1)); animation: pipeline-flow 0.8s linear infinite; }
  @keyframes pipeline-flow { to { stroke-dashoffset: -14; } }
  .pipeline-wire-hit { fill: none; stroke: transparent; stroke-width: 14; cursor: pointer; }
  .pipeline-route { fill: none; stroke: color-mix(in srgb, var(--muted) 60%, var(--bg2)); stroke-width: calc(var(--line-w, 2px) * 0.75); stroke-dasharray: calc(5px * var(--line-s, 1)) calc(4px * var(--line-s, 1)); pointer-events: none; }
  .pipeline-route.is-on-path { stroke: var(--seg); stroke-width: calc(var(--line-w, 2px) * 1.2); }
  .pipeline-route-arrow { fill: var(--muted); }
  .pipeline-route-label { fill: var(--muted); font-size: 11px; pointer-events: none; paint-order: stroke; stroke: var(--bg2); stroke-width: 4px; stroke-linejoin: round; }
  /* Far out: no port or route labels; further out no port dots. */
  .pipeline-canvas.zoom-far .pipeline-port-label, .pipeline-canvas.zoom-far .pipeline-route-label { display: none; }
  .pipeline-canvas.zoom-tiny .pipeline-port-group { display: none; }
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
  .pipeline-palette-icon { display: inline-flex; line-height: 1; }
  .pipeline-hover-card { position: fixed; z-index: 60; box-sizing: border-box; width: 300px; max-width: calc(100vw - 16px); max-height: calc(100vh - 16px); overflow: auto; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--seg, var(--accent)) 45%, var(--border)); border-top: 4px solid var(--seg, var(--accent)); border-radius: 8px; background: var(--bg2); color: var(--text); font-size: var(--fs-meta, 13px); line-height: 1.4; box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35); pointer-events: none; }
  .pipeline-hover-card.is-pinned { pointer-events: auto; }
  .pipeline-hover-card-head { display: flex; gap: 8px; align-items: center; }
  .pipeline-hover-card-name { font-size: 18px; font-weight: 600; overflow-wrap: anywhere; }
  .pipeline-hover-card-type, .pipeline-hover-card-heading, .pipeline-hover-card-times, .pipeline-hover-card-wait { color: var(--muted); }
  .pipeline-hover-card-runs { margin: 6px 0 0; overflow-wrap: anywhere; }
  .pipeline-hover-card-step { margin-top: 6px; padding-left: 8px; border-left: 3px solid var(--seg, var(--accent)); }
  .pipeline-hover-card-step.is-state-failed { border-left-color: var(--danger); }
  .pipeline-hover-card-step.is-state-held { border-left-color: var(--warn); }
  .pipeline-hover-card-step.is-state-succeeded { border-left-color: var(--success); }
  .pipeline-hover-card-ports { margin-top: 6px; }
  .pipeline-hover-card ul { margin: 2px 0 0; padding-left: 16px; overflow-wrap: anywhere; }
  .pipeline-hover-card-problems { color: var(--danger); }
  @media (max-width: 760px) {
    /* One row that scrolls sideways; a sideways swipe scrolls, a drag down still places. */
    .pipeline-palette { flex-wrap: nowrap; overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: none; padding-bottom: 2px; }
    .pipeline-palette::-webkit-scrollbar { display: none; }
    .pipeline-palette-item { touch-action: pan-x; }
  }
`;
