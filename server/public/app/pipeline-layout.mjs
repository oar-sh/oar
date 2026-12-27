// The pipeline canvas's geometry: segments in columns (Arrange, and where
// Arrange+'s pipeline-place.mjs starts) and how the lines between them
// run. DOM-free and model-free: it works on nodes,
// their sizes and the edges between them, so the canvas, the editor and
// the tests all call the same code. Hand-written, no library.
//
// layeredLayout: a layered (Sugiyama-style) layout, left to right. Cycles
// (a route back, `on: { redo: … }`) are broken by turning their back edges
// round; every node goes to the column after its last predecessor; long
// edges get placeholder nodes so their way through the columns between
// stays free; rows are ordered by barycenter sweeps (fewest crossings
// wins), then placed by real box heights with a minimum gap, each as near
// the ports it is wired to as the gap allows.
//
// routeEdges: orthogonal routes around the boxes. Every box plus PADDING
// is an obstacle; A* searches a sparse grid made of the obstacles' edges,
// the port stubs and the channels between them, paying for length, bends
// and for running along or across a line already drawn. Lines that share
// a channel are spread apart afterwards.
//
// placeLabels: a route's label goes on the longest free stretch of its
// line, clear of boxes and of the labels placed before it.

/** A segment card's measures, in canvas units (pipeline-canvas.mjs draws them). */
export const NODE_GEOMETRY = Object.freeze({ width: 200, head: 40, row: 22, pad: 10, port: 5 });
/** Arrange's gaps: between columns, between boxes in a column, and the margin to the origin. */
export const LAYOUT_GAPS = Object.freeze({ column: 120, row: 48, margin: 40 });
/** Arrange's shape: a long chain wraps into bands (rows of columns) near this width over height. */
export const LAYOUT_ASPECT = 1.7;
/** The free room a line keeps around every box. */
export const PADDING = 12;

const BEND_COST = 40;
const SHARE_COST = 4; // per unit of length run along a line already drawn
const CROSS_COST = 12;
const ZONE_COST = 400; // per point of another line's straight last piece run onto
const NEAR_COST = 1; // per unit of length run beside a line drawn less than MIN_GAP away
const MIN_GAP = 12;
const SPREAD = 10;
const CORNER = 8;
const DUMMY_HEIGHT = 16;
// The gap next to a placeholder (a long line's way through a column), and the widest gap between columns.
const DUMMY_GAP = 16;
const MAX_COLUMN_GAP = 140;
// Between two bands; how much better a wrapped layout must fit to be taken, and
// how wide one row must be before it wraps at all (about a wide window at half size).
const BAND_GAP = 64;
const BAND_GAIN = 1.15;
const WRAP_WIDTH = 2400;
const BAND_PULL = 0.3;
// A seeded layout: shuffled starts tried, and how many more crossings than the plain order it may have.
const SEED_TRIES = 6;
const SEED_SLACK = 0.25;

/** A small deterministic random source (mulberry32): the same seed, the same numbers in [0, 1). */
export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `col` shuffled, the members of a group kept together in their order. */
function shuffledUnits(col, groupOf, random) {
  const units = [];
  const byGroup = new Map();
  for (const id of col) {
    if (!groupOf.has(id)) { units.push([id]); continue; }
    const key = groupOf.get(id);
    if (!byGroup.has(key)) { byGroup.set(key, []); units.push(byGroup.get(key)); }
    byGroup.get(key).push(id);
  }
  for (let i = units.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [units[i], units[j]] = [units[j], units[i]];
  }
  return units.flat();
}

// ─── Layered layout ──────────────────────────────────────────────────────────

/**
 * Positions for `nodes` (ids, in file order): a Map id → [x, y].
 * `edges`: [{ from, to, fromY?, toY? }] (fromY / toY: where on the box, from
 * its top, the edge leaves or arrives; the middle when left out).
 * `sizeOf(id)` → { width, height }. `groups`: [[id, …]] kept next to each
 * other within a column (a fan-out, its body and its join). `seed`: 0 is
 * the plain layout; any other number orders the columns from a shuffled
 * start, the same seed the same way. `aspect`: with a number, the layout is
 * compact (narrower gaps beside long lines) and a long row of columns wraps
 * into bands stacked downwards, as many as fit that width over height best;
 * left out, one roomy row (where Arrange+ starts).
 */
export function layeredLayout({ nodes, edges, sizeOf, groups = [], first = null, seed = 0, aspect = null }) {
  const ids = [...new Set(nodes)];
  const known = new Set(ids);
  const links = edges.filter((edge) => known.has(edge.from) && known.has(edge.to) && edge.from !== edge.to);
  const size = new Map(ids.map((id) => [id, sizeOf(id)]));

  // 1. Break cycles: a depth-first walk in file order; an edge back to a node still on the walk turns round.
  const out = new Map(ids.map((id) => [id, []]));
  links.forEach((edge, index) => out.get(edge.from).push(index));
  const reversed = new Set();
  const seen = new Set();
  const onWalk = new Set();
  const order = first && known.has(first) ? [first, ...ids.filter((id) => id !== first)] : ids;
  for (const root of order) {
    if (seen.has(root)) continue;
    const stack = [[root, 0]];
    seen.add(root);
    onWalk.add(root);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const list = out.get(top[0]);
      if (top[1] >= list.length) {
        onWalk.delete(top[0]);
        stack.pop();
        continue;
      }
      const index = list[top[1]++];
      const next = links[index].to;
      if (onWalk.has(next)) reversed.add(index);
      else if (!seen.has(next)) {
        seen.add(next);
        onWalk.add(next);
        stack.push([next, 0]);
      }
    }
  }
  const dag = links.map((edge, index) => (reversed.has(index)
    ? { from: edge.to, to: edge.from, fromY: edge.toY, toY: edge.fromY }
    : { from: edge.from, to: edge.to, fromY: edge.fromY, toY: edge.toY }));

  // 2. Columns: longest path from the sources (the first node, if given, alone in column 0).
  const preds = new Map(ids.map((id) => [id, []]));
  for (const edge of dag) preds.get(edge.to).push(edge.from);
  const layer = new Map();
  const hasFirst = Boolean(first && known.has(first));
  // With a first node, the other sources start one column after it.
  const start = (id) => (hasFirst && id !== first ? 1 : 0);
  const layerOf = (id) => {
    if (layer.has(id)) return layer.get(id);
    layer.set(id, start(id)); // a guard; the graph has no cycles left
    const value = hasFirst && id === first ? 0 : preds.get(id).length ? Math.max(start(id), 1 + Math.max(...preds.get(id).map(layerOf))) : start(id);
    layer.set(id, value);
    return value;
  };
  ids.forEach(layerOf);
  // Pull a node with no predecessors next to the column of its first successor.
  for (const id of ids) {
    if (id === first || preds.get(id).length) continue;
    const next = dag.filter((edge) => edge.from === id).map((edge) => layer.get(edge.to));
    if (next.length) layer.set(id, Math.max(layer.get(id), Math.min(...next) - 1));
  }

  // 3. Placeholders: an edge over several columns gets one per column between.
  const vertices = new Map(ids.map((id) => [id, { id, layer: layer.get(id), height: size.get(id).height, dummy: false }]));
  const segments = []; // { from, to, fromY, toY } between neighbouring columns
  let dummies = 0;
  for (const edge of dag) {
    let from = edge.from;
    let fromY = edge.fromY ?? size.get(edge.from).height / 2;
    for (let column = layer.get(edge.from) + 1; column < layer.get(edge.to); column++) {
      const id = `\u0000d${dummies++}`;
      vertices.set(id, { id, layer: column, height: DUMMY_HEIGHT, dummy: true });
      segments.push({ from, to: id, fromY, toY: DUMMY_HEIGHT / 2 });
      from = id;
      fromY = DUMMY_HEIGHT / 2;
    }
    segments.push({ from, to: edge.to, fromY, toY: edge.toY ?? size.get(edge.to).height / 2 });
  }

  // 4. Order within columns: barycenter sweeps down and up; the order with the fewest crossings wins.
  const columns = [];
  for (const vertex of vertices.values()) (columns[vertex.layer] ||= []).push(vertex.id);
  for (let i = 0; i < columns.length; i++) columns[i] ||= [];
  const groupOf = new Map();
  groups.forEach((members, index) => members.forEach((id) => { if (!groupOf.has(id)) groupOf.set(id, index); }));
  const up = new Map([...vertices.keys()].map((id) => [id, []]));
  const down = new Map([...vertices.keys()].map((id) => [id, []]));
  for (const segment of segments) {
    down.get(segment.from).push(segment.to);
    up.get(segment.to).push(segment.from);
  }
  const crossings = (cols) => {
    let count = 0;
    const position = new Map();
    cols.forEach((col) => col.forEach((id, index) => position.set(id, index)));
    for (let i = 0; i + 1 < cols.length; i++) {
      const pairs = [];
      for (const id of cols[i]) for (const next of down.get(id)) pairs.push([position.get(id), position.get(next)]);
      for (let a = 0; a < pairs.length; a++) {
        for (let b = a + 1; b < pairs.length; b++) {
          if ((pairs[a][0] - pairs[b][0]) * (pairs[a][1] - pairs[b][1]) < 0) count++;
        }
      }
    }
    return count;
  };
  const sortColumn = (col, neighbours, position) => {
    const center = new Map(col.map((id, index) => {
      const near = neighbours.get(id).map((other) => position.get(other)).filter((n) => n !== undefined);
      return [id, near.length ? near.reduce((a, b) => a + b, 0) / near.length : index];
    }));
    // A group sorts by its members' mean, so its members stay together.
    const groupCenter = new Map();
    for (const id of col) {
      if (!groupOf.has(id)) continue;
      const group = groupOf.get(id);
      const list = groupCenter.get(group) || [];
      list.push(center.get(id));
      groupCenter.set(group, list);
    }
    const key = (id) => (groupOf.has(id) ? groupCenter.get(groupOf.get(id)).reduce((a, b) => a + b, 0) / groupCenter.get(groupOf.get(id)).length : center.get(id));
    const was = new Map(col.map((id, index) => [id, index]));
    return [...col].sort((a, b) => key(a) - key(b) || (groupOf.get(a) ?? -1) - (groupOf.get(b) ?? -1) || center.get(a) - center.get(b) || was.get(a) - was.get(b));
  };
  // Members of a group sit where the first of them sits, before any sweep.
  const gather = (col) => {
    const out = [];
    const placed = new Set();
    for (const id of col) {
      if (placed.has(id)) continue;
      const members = groupOf.has(id) ? col.filter((other) => groupOf.get(other) === groupOf.get(id)) : [id];
      for (const member of members) { out.push(member); placed.add(member); }
    }
    return out;
  };
  const sweeps = (start) => {
    let best = start;
    let bestCount = crossings(best);
    const current = best.map((col) => [...col]);
    for (let sweep = 0; sweep < 8 && bestCount > 0; sweep++) {
      const position = new Map();
      current.forEach((col) => col.forEach((id, index) => position.set(id, index)));
      const range = sweep % 2 === 0 ? current.map((_, i) => i).slice(1) : current.map((_, i) => i).reverse().slice(1);
      for (const i of range) {
        current[i] = sortColumn(current[i], sweep % 2 === 0 ? up : down, position);
        current[i].forEach((id, index) => position.set(id, index));
      }
      const count = crossings(current);
      if (count < bestCount) {
        best = current.map((col) => [...col]);
        bestCount = count;
      }
    }
    return { best, bestCount };
  };
  const plain = sweeps(columns.map(gather));
  let { best } = plain;
  if (seed) {
    // The sweeps from a shuffled start (a group moves as one), so ties and
    // local minima fall another way: the first start with at most a few more
    // crossings than the plain order; with none, the plain order.
    const random = seededRandom(seed);
    const limit = plain.bestCount + Math.max(2, Math.ceil(plain.bestCount * SEED_SLACK));
    for (let attempt = 0; attempt < SEED_TRIES && best === plain.best; attempt++) {
      const tried = sweeps(columns.map((col) => shuffledUnits(gather(col), groupOf, random)));
      if (tried.bestCount <= limit) best = tried.best;
    }
  }

  // 5. Widths per column; a gap grows with the lines (box to box) that pass it, up to MAX_COLUMN_GAP.
  const widths = best.map((col) => Math.max(NODE_GEOMETRY.width, ...col.filter((id) => !vertices.get(id).dummy).map((id) => size.get(id).width)));
  const gaps = best.map((_, i) => {
    const passing = new Set(segments.filter((segment) => vertices.get(segment.from).layer === i).map((segment) => `${segment.from}\u0000${segment.to}`)).size;
    const lines = aspect ? passing : segments.filter((segment) => vertices.get(segment.from).layer === i).length;
    return Math.min(aspect ? MAX_COLUMN_GAP : Infinity, Math.max(LAYOUT_GAPS.column, 40 + lines * SPREAD * 2));
  });
  const gapBetween = (a, b) => (aspect && (vertices.get(a).dummy || vertices.get(b).dummy) ? DUMMY_GAP : LAYOUT_GAPS.row);

  // 6. y: each box as near the ports it is wired to as the gap allows (pool adjacent violators per column).
  const y = new Map();
  for (const col of best) {
    let top = LAYOUT_GAPS.margin;
    col.forEach((id, i) => {
      y.set(id, top);
      if (i + 1 < col.length) top += vertices.get(id).height + gapBetween(id, col[i + 1]);
    });
  }
  const settle = (col, wanted) => {
    // Minimises Σ (y_i − wanted_i)² with y_{i+1} ≥ y_i + h_i + gap.
    const offset = [];
    let sum = 0;
    col.forEach((id, i) => {
      offset.push(sum);
      if (i + 1 < col.length) sum += vertices.get(id).height + gapBetween(id, col[i + 1]);
    });
    const blocks = [];
    col.forEach((id, i) => {
      blocks.push({ value: wanted[i] - offset[i], weight: 1, count: 1 });
      while (blocks.length > 1 && blocks[blocks.length - 2].value > blocks[blocks.length - 1].value) {
        const b = blocks.pop();
        const a = blocks.pop();
        blocks.push({ value: (a.value * a.weight + b.value * b.weight) / (a.weight + b.weight), weight: a.weight + b.weight, count: a.count + b.count });
      }
    });
    let i = 0;
    for (const block of blocks) for (let k = 0; k < block.count; k++, i++) y.set(col[i], block.value + offset[i]);
  };
  const arriving = new Map([...vertices.keys()].map((id) => [id, []]));
  const leaving = new Map([...vertices.keys()].map((id) => [id, []]));
  for (const segment of segments) {
    arriving.get(segment.to).push(segment);
    leaving.get(segment.from).push(segment);
  }
  // `band`: column → band; a line to another band does not pull.
  const anchorsOf = (id, which, band) => (which === 'up' ? arriving : leaving).get(id)
    .filter((segment) => !band || band[vertices.get(segment.from).layer] === band[vertices.get(segment.to).layer])
    .map((segment) => (which === 'up' ? y.get(segment.from) + segment.fromY - segment.toY : y.get(segment.to) + segment.toY - segment.fromY));
  // In bands, each box is also pulled a little towards its band's middle, so a band stays low.
  const middleOf = (band, k) => {
    const boxes = best.flatMap((col, i) => (band[i] === k ? col : [])).filter((id) => !vertices.get(id).dummy);
    return boxes.reduce((sum, id) => sum + y.get(id) + vertices.get(id).height / 2, 0) / boxes.length;
  };
  const settleAll = (band = null) => {
    for (let round = 0; round < 8; round++) {
      const range = round % 2 === 0 ? best.map((_, i) => i) : best.map((_, i) => i).reverse();
      const middles = band ? [...new Set(band)].map((k) => middleOf(band, k)) : [];
      for (const i of range) {
        const col = best[i];
        const wanted = col.map((id) => {
          const near = [...anchorsOf(id, 'up', band), ...(round > 0 ? anchorsOf(id, 'down', band) : [])];
          if (!near.length) return y.get(id);
          near.sort((a, b) => a - b);
          const mid = near.length >> 1;
          const at = near.length % 2 ? near[mid] : (near[mid - 1] + near[mid]) / 2;
          return band ? at + (middles[band[i]] - vertices.get(id).height / 2 - at) * BAND_PULL : at;
        });
        settle(col, wanted);
      }
    }
  };
  settleAll();
  // 7. Bands: the columns cut into runs, each run from the left margin, stacked downwards.
  const spanOf = (from, to) => {
    let top = Infinity;
    let bottom = -Infinity;
    for (let i = from; i < to; i++) for (const id of best[i].filter((one) => !vertices.get(one).dummy)) { top = Math.min(top, y.get(id)); bottom = Math.max(bottom, y.get(id) + vertices.get(id).height); }
    return { top, bottom };
  };
  const bandsOf = (count) => {
    const total = widths.reduce((sum, width, i) => sum + width + (i + 1 < widths.length ? gaps[i] : 0), 0);
    const cuts = [0];
    let run = 0;
    for (let i = 0; i < best.length; i++) {
      const add = widths[i] + (run ? gaps[i - 1] : 0);
      // A new band once this one is as wide as its share and enough columns are left.
      if (run && cuts.length < count && run + add / 2 > total / count && best.length - i >= count - cuts.length) { cuts.push(i); run = widths[i]; } else run += add;
    }
    cuts.push(best.length);
    return cuts.slice(1).map((to, k) => ({ from: cuts[k], to }));
  };
  const placed = (bands) => {
    const columnX = [];
    const shift = [];
    let top = LAYOUT_GAPS.margin;
    let width = 0;
    for (const { from, to } of bands) {
      let x = LAYOUT_GAPS.margin;
      for (let i = from; i < to; i++) { columnX[i] = x; x += widths[i] + (i + 1 < to ? gaps[i] : 0); }
      width = Math.max(width, x - LAYOUT_GAPS.margin);
      const span = spanOf(from, to);
      for (let i = from; i < to; i++) shift[i] = top - span.top;
      top += span.bottom - span.top + BAND_GAP;
    }
    return { columnX, shift, width, height: top - BAND_GAP - LAYOUT_GAPS.margin, y: new Map(y) };
  };
  let layout = placed([{ from: 0, to: best.length }]);
  if (aspect && layout.width > WRAP_WIDTH) {
    const fit = ({ width, height }) => Math.min(aspect / width, 1 / height);
    let score = fit(layout);
    const single = layout.y;
    for (let count = 2; count <= Math.ceil(best.length / 2); count++) {
      const bands = bandsOf(count);
      const band = [];
      bands.forEach(({ from, to }, k) => { for (let i = from; i < to; i++) band[i] = k; });
      // Each band settles again on its own lines, from the one-band places.
      for (const [id, at] of single) y.set(id, at);
      settleAll(band);
      const tried = placed(bands);
      if (fit(tried) > score * BAND_GAIN) { layout = tried; score = fit(tried); }
    }
  }
  const positions = new Map();
  for (const id of ids) positions.set(id, [Math.round(layout.columnX[layer.get(id)]), Math.round(layout.y.get(id) + layout.shift[layer.get(id)])]);
  return positions;
}

// ─── Routing ─────────────────────────────────────────────────────────────────

const STEP = { right: [1, 0], left: [-1, 0], down: [0, 1], up: [0, -1] };
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const DIR_INDEX = { right: 0, left: 1, down: 2, up: 3 };
const OPPOSITE = [1, 0, 3, 2];

// The search's limits. A line first looks in a window round its two ends
// (WINDOW canvas units beyond them), then, if nothing was found there, on
// the whole grid. One render spends at most BUDGET_STEPS on searching, so
// the same canvas gets the same lines; BUDGET_MS is only a safety cap for a
// slow machine. The lines left after that take the cheap way (cheapRoute).
const WINDOW = 160;
// A line goes straight into its end for this long (into a card's top, into an
// input port) where the room allows; another line crossing that last piece
// pays ZONE_COST for it.
const ENTRY = { down: 28, right: 20 };
// A line takes the old S curve when that clears every card by this much.
export const CURVE_CLEAR = 6;
const CURVE_SAMPLES = 24;
// A curve's piece this slanted or less (rise over run) counts as running along the grid.
const SLANT = 0.25;
const LINE_STEPS = 40000;
const BUDGET_STEPS = 1000000;
const BUDGET_MS = 1000;
// Among equal costs, the state nearer the goal first. Once a render has
// spent WEIGHT_AFTER steps (a crowded canvas), the search leans toward the
// goal instead: far fewer states looked at, the lines a little worse.
const TIE = 1 + 1e-6;
const LEAN = 2;
const WEIGHT_AFTER = 300000;
// A line the search inside its window did not find is searched on the whole
// grid leaning hard toward the goal: found in few steps, not the cheap way.
const GREEDY = 3;

const sortedUnique = (values) => [...new Set(values.map((n) => Math.round(n * 2) / 2))].sort((a, b) => a - b);

function withMidpoints(values) {
  const out = [];
  values.forEach((value, i) => {
    out.push(value);
    if (i + 1 < values.length && values[i + 1] - value > 2) out.push((value + values[i + 1]) / 2);
  });
  return out;
}

/** The first index of sorted `values` whose value is above `limit`. */
function firstAbove(values, limit) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] > limit) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Leaves out the points in the middle of a straight run. */
export function simplifyPoints(points) {
  const out = [];
  for (const point of points) {
    if (out.length && out[out.length - 1][0] === point[0] && out[out.length - 1][1] === point[1]) continue;
    if (out.length >= 2) {
      const [a, b] = [out[out.length - 2], out[out.length - 1]];
      if ((a[0] === b[0] && b[0] === point[0]) || (a[1] === b[1] && b[1] === point[1])) out.pop();
    }
    out.push(point);
  }
  return out;
}

// The search's arrays, kept between renders and grown when a grid needs more.
let pool = null;
function searchArrays(states) {
  if (!pool || pool.g.length < states) {
    const size = Math.max(states, pool ? pool.g.length * 2 : 0);
    pool = { g: new Float64Array(size), prev: new Int32Array(size), seen: new Uint32Array(size), closed: new Uint32Array(size), round: 0 };
  }
  // A new round marks every state unseen without clearing the arrays.
  if (++pool.round >= 0xffffffff) {
    pool.seen.fill(0);
    pool.closed.fill(0);
    pool.round = 1;
  }
  return pool;
}

/** A binary min-heap of (f, state) on typed arrays. */
class Heap {
  constructor() {
    this.f = new Float64Array(1024);
    this.s = new Int32Array(1024);
    this.size = 0;
  }
  clear() { this.size = 0; }
  push(f, state) {
    if (this.size === this.f.length) {
      const f2 = new Float64Array(this.size * 2);
      const s2 = new Int32Array(this.size * 2);
      f2.set(this.f);
      s2.set(this.s);
      this.f = f2;
      this.s = s2;
    }
    const { f: fs, s: ss } = this;
    let i = this.size++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (fs[parent] <= f) break;
      fs[i] = fs[parent];
      ss[i] = ss[parent];
      i = parent;
    }
    fs[i] = f;
    ss[i] = state;
  }
  /** Takes the smallest off; answers its state. */
  pop() {
    const { f: fs, s: ss } = this;
    const top = ss[0];
    const n = --this.size;
    if (n > 0) {
      const lastF = fs[n];
      const lastS = ss[n];
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        if (left >= n) break;
        const child = left + 1 < n && fs[left + 1] < fs[left] ? left + 1 : left;
        if (fs[child] >= lastF) break;
        fs[i] = fs[child];
        ss[i] = ss[child];
        i = child;
      }
      fs[i] = lastF;
      ss[i] = lastS;
    }
    return top;
  }
}
const heap = new Heap();

/** What the last routeEdges call did: lines drawn as curves, lines searched, lines that took the cheap way (and their ids), search steps, ms. */
export const routingStats = { curved: 0, searched: 0, cheap: 0, cheapIds: [], steps: 0, ms: 0 };

const clock = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());

/**
 * The old S curve of a line, as points along it with the curve's four
 * control points in `curve`; null for ends it has no curve for.
 */
export function curveOf({ from, fromDir, to, toDir }) {
  let c1;
  let c2;
  if (fromDir === 'right' && toDir === 'right') {
    const bend = Math.max(40, Math.abs(to[0] - from[0]) / 2);
    [c1, c2] = [[from[0] + bend, from[1]], [to[0] - bend, to[1]]];
  } else if (fromDir === 'down' && toDir === 'down') {
    [c1, c2] = [[from[0], from[1] + 60], [to[0], to[1] - 60]];
  } else return null;
  const points = [];
  for (let n = 0; n <= CURVE_SAMPLES; n++) {
    const t = n / CURVE_SAMPLES;
    const u = 1 - t;
    points.push([0, 1].map((c) => u * u * u * from[c] + 3 * u * u * t * c1[c] + 3 * u * t * t * c2[c] + t * t * t * to[c]));
  }
  points[0] = [...from];
  points[CURVE_SAMPLES] = [...to];
  points.curve = [from, c1, c2, to];
  return points;
}

/** The two halves of the cubic `c` (four control points), split at t. */
function splitCubic(c, t) {
  const mix = (p, q) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
  const [a, b, d] = [mix(c[0], c[1]), mix(c[1], c[2]), mix(c[2], c[3])];
  const [e, f] = [mix(a, b), mix(b, d)];
  const m = mix(e, f);
  return [[c[0], a, e, m], [m, f, d, c[3]]];
}

/** Whether the cubic `c` runs through the inside of `box`: halved until its control points miss the box or lie on its chord. */
function cubicHitsBox(c, box, depth = 0) {
  const x0 = box.x;
  const x1 = box.x + box.width;
  const y0 = box.y;
  const y1 = box.y + box.height;
  if (c.every(([x]) => x <= x0) || c.every(([x]) => x >= x1) || c.every(([, y]) => y <= y0) || c.every(([, y]) => y >= y1)) return false;
  const off = (p, t) => Math.abs(p[0] - (c[0][0] + (c[3][0] - c[0][0]) * t)) + Math.abs(p[1] - (c[0][1] + (c[3][1] - c[0][1]) * t));
  if (depth >= 16 || Math.max(off(c[1], 1 / 3), off(c[2], 2 / 3)) < 0.02) return lineHitsBox([c[0], c[3]], box);
  const [p, q] = splitCubic(c, 0.5);
  return cubicHitsBox(p, box, depth + 1) || cubicHitsBox(q, box, depth + 1);
}

/** The part of a curve (0 to 1) from its end `p`, bent towards `q`, in which it may still be close to its own card. */
export function leavingPart(p, q) {
  return Math.min(0.25, (2 * CURVE_CLEAR) / Math.max(1, 3 * Math.hypot(q[0] - p[0], q[1] - p[1])));
}

/**
 * Whether a curve stays out of every box, and CURVE_CLEAR away from them
 * except for its first and last 2 × CURVE_CLEAR or so (where it leaves its
 * port and comes into its end).
 */
function curveClear(points, boxes) {
  const c = points.curve;
  const [t0, t1] = [leavingPart(c[0], c[1]), 1 - leavingPart(c[3], c[2])];
  const [, rest] = splitCubic(c, t0);
  const [middle] = splitCubic(rest, (t1 - t0) / (1 - t0));
  const xs = c.map(([x]) => x);
  const ys = c.map(([, y]) => y);
  const [left, right, top, bottom] = [Math.min(...xs) - CURVE_CLEAR, Math.max(...xs) + CURVE_CLEAR, Math.min(...ys) - CURVE_CLEAR, Math.max(...ys) + CURVE_CLEAR];
  return boxes.every((box) => {
    if (box.x >= right || box.x + box.width <= left || box.y >= bottom || box.y + box.height <= top) return true;
    if (cubicHitsBox(c, box)) return false;
    const wide = { x: box.x - CURVE_CLEAR, y: box.y - CURVE_CLEAR, width: box.width + 2 * CURVE_CLEAR, height: box.height + 2 * CURVE_CLEAR };
    return !cubicHitsBox(middle, wide);
  });
}

/** The `edges` ({ from, fromDir, to, toDir }, as routeEdges takes them) whose plain curve a card is in the way of. */
export function blockedCurves(cards, edges) {
  return edges.filter((edge) => {
    const curve = curveOf(edge);
    return !(curve && curveClear(curve, cards));
  });
}

/**
 * Orthogonal routes around `boxes` (Map id → { x, y, width, height }).
 * `edges`: [{ id, from: [x, y], fromDir, to: [x, y], toDir }]; fromDir is
 * the way the line leaves its start (right for an output port, down for a
 * route), toDir the way it goes into its end (right into an input port,
 * down into a box's top). Answers a Map id → [[x, y], …], each line from
 * its start to its end: the old S curve where that is clear of the boxes
 * (points along it, the control points in `curve`), else right angles only.
 */
export function routeEdges({ boxes, edges, padding = PADDING, budgetMs = BUDGET_MS, budgetSteps = BUDGET_STEPS }) {
  const obstacles = [...boxes.values()].map((box) => ({ x: box.x - padding, y: box.y - padding, width: box.width + 2 * padding, height: box.height + 2 * padding }));
  const stub = (point, dir, sign) => [point[0] + sign * STEP[dir][0] * padding, point[1] + sign * STEP[dir][1] * padding];
  // The straight last piece: ENTRY long where the room in front of the end
  // allows (a box's padding away from the nearest box there), else padding.
  const reachOf = (point, dir) => {
    let room = Infinity;
    for (const box of boxes.values()) {
      if (dir === 'down' && box.y < point[1] && point[0] > box.x - padding && point[0] < box.x + box.width + padding) room = Math.min(room, point[1] - Math.min(point[1], box.y + box.height));
      if (dir === 'right' && box.x < point[0] && point[1] > box.y - padding && point[1] < box.y + box.height + padding) room = Math.min(room, point[0] - Math.min(point[0], box.x + box.width));
    }
    return Math.max(padding, Math.min(ENTRY[dir] || 0, room - padding));
  };
  const entry = (point, dir) => {
    const length = reachOf(point, dir);
    return [point[0] - STEP[dir][0] * length, point[1] - STEP[dir][1] * length];
  };
  const results = new Map();
  // Lines whose S curve is clear of the cards keep it; the rest are routed.
  const solid = [...boxes.values()];
  const routed = [];
  for (const edge of edges) {
    const curve = curveOf(edge);
    if (curve && curveClear(curve, solid)) results.set(edge.id, curve);
    else routed.push(edge);
  }
  // The straight last piece of each routed line, kept clear of the others;
  // a curve that would cross one is routed too.
  const entryZone = (edge) => {
    const [ex, ey] = entry(edge.to, edge.toDir);
    const [tx, ty] = edge.to;
    if (edge.toDir === 'down' && ty - ey > 1) return { x: tx - 1, y: ey + 1, width: 2, height: ty - ey - 1, end: edge.to };
    if (edge.toDir === 'right' && tx - ex > 1) return { x: ex + 1, y: ty - 1, width: tx - ex - 1, height: 2, end: edge.to };
    return null;
  };
  let zones = routed.map(entryZone).filter(Boolean);
  for (let moved = true; moved;) {
    moved = false;
    for (const edge of edges) {
      const curve = results.get(edge.id);
      if (!curve || !zones.some((zone) => cubicHitsBox(curve.curve, zone))) continue;
      results.delete(edge.id);
      routed.push(edge);
      const zone = entryZone(edge);
      if (zone) zones = [...zones, zone];
      moved = true;
    }
  }
  const plans = routed.map((edge) => ({ ...edge, start: stub(edge.from, edge.fromDir, 1), end: entry(edge.to, edge.toDir) }));

  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  const reach = (x0, y0, x1, y1) => {
    left = Math.min(left, x0);
    right = Math.max(right, x1);
    top = Math.min(top, y0);
    bottom = Math.max(bottom, y1);
  };
  for (const box of obstacles) reach(box.x, box.y, box.x + box.width, box.y + box.height);
  for (const plan of plans) for (const [x, y] of [plan.start, plan.end]) reach(x, y, x, y);
  if (left === Infinity) reach(0, 0, 0, 0);
  const xs = withMidpoints(sortedUnique([left - 3 * padding, right + 3 * padding, ...obstacles.flatMap((box) => [box.x, box.x + box.width]), ...plans.flatMap((p) => [p.start[0], p.end[0]])]));
  const ys = withMidpoints(sortedUnique([top - 3 * padding, bottom + 3 * padding, ...obstacles.flatMap((box) => [box.y, box.y + box.height]), ...plans.flatMap((p) => [p.start[1], p.end[1]])]));
  const xIndex = new Map(xs.map((value, i) => [value, i]));
  const yIndex = new Map(ys.map((value, i) => [value, i]));
  const W = xs.length;
  const H = ys.length;

  // The obstacles drawn into the grid once: points strictly inside a box,
  // and steps (to the right: blockedX, down: blockedY) whose middle is.
  const blockedPoint = new Uint8Array(W * H);
  const blockedX = new Uint8Array(W * H);
  const blockedY = new Uint8Array(W * H);
  const within = (value, lo, hi) => value > lo + 0.01 && value < hi - 0.01;
  for (const box of obstacles) {
    const x1 = box.x + box.width;
    const y1 = box.y + box.height;
    const i0 = Math.max(0, firstAbove(xs, box.x) - 1);
    const i1 = Math.min(W - 1, firstAbove(xs, x1));
    const j0 = Math.max(0, firstAbove(ys, box.y) - 1);
    const j1 = Math.min(H - 1, firstAbove(ys, y1));
    for (let j = j0; j <= j1; j++) {
      const yIn = within(ys[j], box.y, y1);
      const yMidIn = j + 1 < H && within((ys[j] + ys[j + 1]) / 2, box.y, y1);
      for (let i = i0; i <= i1; i++) {
        const xIn = within(xs[i], box.x, x1);
        const at = j * W + i;
        if (xIn && yIn) blockedPoint[at] = 1;
        if (yIn && i + 1 < W && within((xs[i] + xs[i + 1]) / 2, box.x, x1)) blockedX[at] = 1;
        if (xIn && yMidIn) blockedY[at] = 1;
      }
    }
  }
  // The straight last pieces: the grid points on them (2 in blockedPoint, a
  // box's are 1); a line pays ZONE_COST for each it runs onto.
  const snap = (point) => [xIndex.get(Math.round(point[0] * 2) / 2), yIndex.get(Math.round(point[1] * 2) / 2)];
  for (const plan of plans) {
    const [ei, ej] = snap(plan.end);
    if (plan.toDir === 'down') for (let j = ej + 1; j < H && ys[j] < plan.to[1]; j++) blockedPoint[j * W + ei] |= 2;
    else if (plan.toDir === 'right') for (let i = ei + 1; i < W && xs[i] < plan.to[0]; i++) blockedPoint[ej * W + i] |= 2;
  }
  // Whether the step from point `at` in direction d is free (its end and its middle).
  const freeStep = (at, d) => {
    switch (d) {
      case 0: return !(blockedPoint[at + 1] & 1) && !blockedX[at];
      case 1: return !(blockedPoint[at - 1] & 1) && !blockedX[at - 1];
      case 2: return !(blockedPoint[at + W] & 1) && !blockedY[at];
      default: return !(blockedPoint[at - W] & 1) && !blockedY[at - W];
    }
  };

  // What the lines drawn so far use: steps (for sharing) and points (crossing: 1 across, 2 along).
  const usedX = new Uint16Array(W * H);
  const usedY = new Uint16Array(W * H);
  const usedPoint = new Uint8Array(W * H);
  // Steps less than MIN_GAP beside a line drawn so far (same direction, a nearby row or column).
  const nearX = new Uint16Array(W * H);
  const nearY = new Uint16Array(W * H);
  const nearStep = (at, d) => (d === 0 ? nearX[at] : d === 1 ? nearX[at - 1] : d === 2 ? nearY[at] : nearY[at - W]);
  const usedStep = (at, d) => (d === 0 ? usedX[at] : d === 1 ? usedX[at - 1] : d === 2 ? usedY[at] : usedY[at - W]);
  const markStep = (at, d) => {
    if (d === 0) usedX[at]++;
    else if (d === 1) usedX[at - 1]++;
    else if (d === 2) usedY[at]++;
    else usedY[at - W]++;
  };

  const arrays = searchArrays(W * H * 4);
  const { g: gScore, prev, seen, closed } = arrays;
  const started = clock();
  let spent = 0;
  let over = false;
  let cheap = 0;
  const cheapIds = [];

  /** A* from (si, sj) to (gi, gj) inside the window; answers the goal's state or -1. */
  const search = (si, sj, startDir, gi, gj, goalDir, window, limit, greedy = 0) => {
    const [wi0, wj0, wi1, wj1] = window;
    const weight = Math.max(greedy, spent < WEIGHT_AFTER ? TIE : LEAN);
    const round = ++arrays.round;
    const gx = xs[gi];
    const gy = ys[gj];
    const h = (i, j, d) => {
      const dx = gx - xs[i];
      const dy = gy - ys[j];
      let bends = 0;
      if (d < 2) bends = dy !== 0 ? 1 : (dx !== 0 && Math.sign(dx) !== DIRS[d][0] ? 2 : 0);
      else bends = dx !== 0 ? 1 : (dy !== 0 && Math.sign(dy) !== DIRS[d][1] ? 2 : 0);
      return Math.abs(dx) + Math.abs(dy) + bends * BEND_COST;
    };
    const startAt = sj * W + si;
    const goalAt = gj * W + gi;
    const first = startAt * 4 + startDir;
    gScore[first] = 0;
    prev[first] = -1;
    seen[first] = round;
    heap.clear();
    heap.push(h(si, sj, startDir), first);
    let steps = 0;
    while (heap.size) {
      const state = heap.pop();
      if (closed[state] === round) continue;
      closed[state] = round;
      const at = state >> 2;
      if (at === goalAt) return { state, steps };
      if (++steps > limit) break;
      const d0 = state & 3;
      const i = at % W;
      const j = (at - i) / W;
      const g0 = gScore[state];
      for (let d = 0; d < 4; d++) {
        if (d === OPPOSITE[d0]) continue;
        const ni = i + DIRS[d][0];
        const nj = j + DIRS[d][1];
        if (ni < wi0 || nj < wj0 || ni > wi1 || nj > wj1) continue;
        const next = nj * W + ni;
        const isGoal = next === goalAt;
        if (!isGoal && at !== startAt && !freeStep(at, d)) continue;
        const length = d < 2 ? Math.abs(xs[ni] - xs[i]) : Math.abs(ys[nj] - ys[j]);
        let g = g0 + length;
        if (d !== d0) g += BEND_COST;
        if (isGoal && d !== goalDir) g += BEND_COST;
        g += usedStep(at, d) * SHARE_COST * length + nearStep(at, d) * NEAR_COST * length;
        if (!isGoal && usedPoint[next] & (d < 2 ? 2 : 1)) g += CROSS_COST;
        if (!isGoal && blockedPoint[next] & 2) g += ZONE_COST;
        const nextState = next * 4 + d;
        if (seen[nextState] === round && gScore[nextState] <= g) continue;
        seen[nextState] = round;
        gScore[nextState] = g;
        prev[nextState] = state;
        heap.push(g + h(ni, nj, d) * weight, nextState);
      }
    }
    return { state: -1, steps };
  };

  /** Steps along the grid from point a to point b (same row or column) that run inside a box. */
  let rowSum = null; // rowSum[j * W + i]: the blocked steps in row j left of point i
  let colSum = null; // colSum[j * W + i]: the blocked steps in column i above point j
  const blockedAlong = (ai, aj, bi, bj) => {
    if (!rowSum) {
      rowSum = new Int32Array(W * H);
      colSum = new Int32Array(W * H);
      for (let j = 0; j < H; j++) {
        for (let i = 0; i < W; i++) {
          const at = j * W + i;
          if (i + 1 < W) rowSum[at + 1] = rowSum[at] + (blockedX[at] | (blockedPoint[at + 1] & 1));
          if (j + 1 < H) colSum[at + W] = colSum[at] + (blockedY[at] | (blockedPoint[at + W] & 1));
        }
      }
    }
    if (aj === bj) return rowSum[aj * W + Math.max(ai, bi)] - rowSum[aj * W + Math.min(ai, bi)];
    return colSum[Math.max(aj, bj) * W + ai] - colSum[Math.min(aj, bj) * W + ai];
  };

  /**
   * The cheap way, when the search found nothing or the budget is spent: a
   * Z through a column (or a row) between the ends, the free one nearest
   * the middle; through the fewest boxes when none is free.
   */
  const cheapRoute = (si, sj, gi, gj) => {
    let best = null;
    const consider = (points) => {
      let hits = 0;
      for (let k = 0; k + 1 < points.length && (!best || hits < best.hits); k++) hits += blockedAlong(...points[k], ...points[k + 1]);
      if (!best || hits < best.hits) best = { hits, points };
      return hits === 0;
    };
    const byMiddle = (a, b) => {
      const list = [];
      for (let k = Math.min(a, b); k <= Math.max(a, b); k++) list.push(k);
      const mid = (a + b) / 2;
      return list.sort((p, q) => Math.abs(p - mid) - Math.abs(q - mid));
    };
    for (const ci of byMiddle(si, gi)) if (consider([[si, sj], [ci, sj], [ci, gj], [gi, gj]])) return best.points;
    for (const cj of byMiddle(sj, gj)) if (consider([[si, sj], [si, cj], [gi, cj], [gi, gj]])) return best.points;
    // Round the outside: the grid's top or bottom row.
    for (const cj of [0, H - 1]) if (consider([[si, sj], [si, cj], [gi, cj], [gi, gj]])) return best.points;
    return best.points;
  };

  const markPath = (path) => {
    for (let k = 0; k + 1 < path.length; k++) {
      const [ai, aj] = path[k];
      const [bi, bj] = path[k + 1];
      const d = bi > ai ? 0 : bi < ai ? 1 : bj > aj ? 2 : 3;
      for (let i = ai, j = aj; i !== bi || j !== bj;) {
        markStep(j * W + i, d);
        const from = d < 2 ? Math.min(i, i + DIRS[d][0]) : Math.min(j, j + DIRS[d][1]);
        if (d < 2) {
          for (let jj = j - 1; jj >= 0 && ys[j] - ys[jj] < MIN_GAP; jj--) nearX[jj * W + from]++;
          for (let jj = j + 1; jj < H && ys[jj] - ys[j] < MIN_GAP; jj++) nearX[jj * W + from]++;
        } else {
          for (let ii = i - 1; ii >= 0 && xs[i] - xs[ii] < MIN_GAP; ii--) nearY[from * W + ii]++;
          for (let ii = i + 1; ii < W && xs[ii] - xs[i] < MIN_GAP; ii++) nearY[from * W + ii]++;
        }
        i += DIRS[d][0];
        j += DIRS[d][1];
        usedPoint[j * W + i] |= d < 2 ? 2 : 1;
      }
    }
  };

  // The curves count as lines drawn: a step less than MIN_GAP beside one of
  // their flat (or steep) pieces (SLANT), in the same direction, is near a line.
  // Not while a piece is still in the lane of a port the curve shares with a
  // routed line: that line has to leave or enter along the same lane.
  const shared = new Set(plans.flatMap((plan) => [String(plan.from), String(plan.to)]));
  for (const points of results.values()) {
    const [first, last] = [points[0], points[points.length - 1]].map((end) => (shared.has(String(end)) ? end : [NaN, NaN]));
    for (let k = 0; k + 1 < points.length; k++) {
      const [a, b] = [points[k], points[k + 1]];
      const [dx, dy] = [Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])];
      if (dy > dx * SLANT && dx > dy * SLANT) continue;
      const flat = dy <= dx;
      const [c, o] = flat ? [0, 1] : [1, 0];
      const [along, across] = flat ? [xs, ys] : [ys, xs];
      const [lo, hi] = [Math.min(a[c], b[c]), Math.max(a[c], b[c])];
      const mid = (a[o] + b[o]) / 2;
      if (Math.abs(mid - first[o]) < MIN_GAP || Math.abs(mid - last[o]) < MIN_GAP) continue;
      for (let m = Math.max(0, firstAbove(across, mid - MIN_GAP)); m < across.length && across[m] < mid + MIN_GAP; m++) {
        for (let n = Math.max(0, firstAbove(along, lo) - 1); n + 1 < along.length && along[n] < hi; n++) {
          if (flat) nearX[m * W + n]++;
          else nearY[n * W + m]++;
        }
      }
    }
  }
  // Short lines first: they have the fewest ways round.
  const queue = plans.map((plan, index) => ({ plan, index }))
    .sort((a, b) => (Math.abs(a.plan.start[0] - a.plan.end[0]) + Math.abs(a.plan.start[1] - a.plan.end[1])) - (Math.abs(b.plan.start[0] - b.plan.end[0]) + Math.abs(b.plan.start[1] - b.plan.end[1])) || a.index - b.index);
  for (const { plan } of queue) {
    const [si, sj] = snap(plan.start);
    const [gi, gj] = snap(plan.end);
    const startDir = DIR_INDEX[plan.fromDir];
    const goalDir = DIR_INDEX[plan.toDir];
    let found = -1;
    // An end shut in by boxes (a card moved onto another) cannot be reached: no search.
    const shut = (i, j) => DIRS.every(([di, dj]) => {
      const ni = i + di;
      const nj = j + dj;
      return ni < 0 || nj < 0 || ni >= W || nj >= H || blockedPoint[nj * W + ni] & 1;
    });
    if (!over && !shut(si, sj) && !shut(gi, gj)) {
      const lo = [Math.min(plan.start[0], plan.end[0]) - WINDOW, Math.min(plan.start[1], plan.end[1]) - WINDOW];
      const hi = [Math.max(plan.start[0], plan.end[0]) + WINDOW, Math.max(plan.start[1], plan.end[1]) + WINDOW];
      const window = [Math.max(0, firstAbove(xs, lo[0]) - 1), Math.max(0, firstAbove(ys, lo[1]) - 1), Math.min(W - 1, firstAbove(xs, hi[0])), Math.min(H - 1, firstAbove(ys, hi[1]))];
      const whole = [0, 0, W - 1, H - 1];
      const areas = window[0] === 0 && window[1] === 0 && window[2] === W - 1 && window[3] === H - 1 ? [whole] : [window, whole];
      for (const area of areas) {
        const room = Math.min(LINE_STEPS, budgetSteps - spent);
        if (room <= 0) break;
        const answer = search(si, sj, startDir, gi, gj, goalDir, area, room, area === areas[0] ? 0 : GREEDY);
        spent += answer.steps;
        found = answer.state;
        if (found >= 0) break;
      }
      if (spent >= budgetSteps || clock() - started > budgetMs) over = true;
    }
    let path;
    if (found >= 0) {
      path = [];
      for (let state = found; state >= 0; state = prev[state]) {
        const at = state >> 2;
        path.push([at % W, Math.floor(at / W)]);
      }
      path.reverse();
      path = simplifyPoints(path);
    } else {
      path = cheapRoute(si, sj, gi, gj);
      cheap++;
      cheapIds.push(plan.id);
    }
    markPath(path);
    const middle = path.map(([i, j]) => [xs[i], ys[j]]);
    results.set(plan.id, simplifyPoints([plan.from, ...middle, plan.to]));
  }
  spreadShared(results, [...boxes.values(), ...zones]);
  Object.assign(routingStats, { curved: edges.length - plans.length, searched: plans.length - cheap, cheap, cheapIds, steps: spent, ms: clock() - started });
  return results;
}

/**
 * Lines of different edges that run along the same channel side by side
 * (not their first and last stretch, which hold their ports) move apart
 * by SPREAD, in place. Stretches closer than SPREAD count as one channel.
 * A stretch whose move would take it, or the stretches joining it, into one
 * of `boxes`, or would shorten its line's straight last piece, stays where
 * it was; a box with an `end` (a line's last piece) does not count for the
 * lines that end there.
 */
export function spreadShared(routes, boxes = []) {
  const cards = [...boxes];
  for (const axis of ['h', 'v']) {
    // Stretches: { id, k (index of its first point), at (the fixed coordinate), lo, hi }.
    const stretches = [];
    for (const [id, points] of routes) {
      if (points.curve) continue;
      for (let k = 1; k + 2 < points.length; k++) {
        const [a, b] = [points[k], points[k + 1]];
        const horizontal = a[1] === b[1];
        if ((axis === 'h') !== horizontal) continue;
        const at = horizontal ? a[1] : a[0];
        const [lo, hi] = horizontal ? [Math.min(a[0], b[0]), Math.max(a[0], b[0])] : [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
        stretches.push({ id, k, at, lo, hi, points });
      }
    }
    // Channels: stretches whose coordinates lie less than SPREAD from the next one's.
    stretches.sort((a, b) => a.at - b.at);
    const channels = [];
    for (const stretch of stretches) {
      const last = channels[channels.length - 1];
      if (last && stretch.at - last[last.length - 1].at < SPREAD) last.push(stretch);
      else channels.push([stretch]);
    }
    for (const list of channels) {
      list.sort((a, b) => a.lo - b.lo);
      // Groups of stretches that overlap along the line.
      let group = [];
      let reach = -Infinity;
      const flush = () => {
        const ids = [...new Set(group.map((s) => s.id))];
        if (ids.length > 1) {
          const at = group.reduce((sum, s) => sum + s.at, 0) / group.length;
          // Order: by the side each line turns to after the shared stretch, so
          // they do not cross each other. Of two that turn the same way, the
          // longer goes on the outside: it passes the other's turn, not its line.
          const after = (s) => {
            const next = s.points[s.k + 2];
            return axis === 'h' ? next[1] - at : next[0] - at;
          };
          const length = (s) => s.hi - s.lo;
          const key = (s) => {
            const side = Math.sign(after(s));
            return [side, side > 0 ? -length(s) : length(s), after(s)];
          };
          const sorted = [...group].sort((a, b) => {
            const [x, y] = [key(a), key(b)];
            return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || (a.id < b.id ? -1 : 1);
          });
          const slot = new Map();
          sorted.forEach((s) => { if (!slot.has(s.id)) slot.set(s.id, slot.size); });
          const gap = Math.min(SPREAD, 20 / (ids.length - 1));
          const c = axis === 'h' ? 1 : 0;
          const offset = (s) => (slot.get(s.id) - (ids.length - 1) / 2) * gap;
          const allowed = (s, moved) => {
            const near = s.points.slice(s.k - 1, s.k + 3).map((point, n) => (n === 1 || n === 2 ? (c ? [point[0], moved] : [moved, point[1]]) : point));
            const last = s.points[s.points.length - 1];
            // The straight last piece may get longer, never shorter.
            if (s.k + 2 === s.points.length - 1 && Math.abs(last[c] - moved) < Math.abs(last[c] - s.points[s.k + 1][c])) return false;
            return !cards.some((box) => !(box.end && box.end[0] === last[0] && box.end[1] === last[1]) && lineHitsBox(near, box));
          };
          // Round their middle; where one may not move, round that one, so all
          // still get apart; else each that may moves.
          const base = [at, ...group.map((s) => s.at - offset(s))].find((b) => group.every((s) => allowed(s, b + offset(s))));
          for (const s of group) {
            const moved = (base ?? at) + offset(s);
            if (base === undefined && !allowed(s, moved)) continue;
            s.points[s.k][c] = moved;
            s.points[s.k + 1][c] = moved;
          }
        }
        group = [];
      };
      for (const stretch of list) {
        if (stretch.lo >= reach) flush();
        group.push(stretch);
        reach = Math.max(reach, stretch.hi);
      }
      flush();
    }
  }
}

/** An SVG path along right-angled `points`, corners rounded. */
export function orthogonalPath(points, radius = CORNER) {
  if (!points.length) return '';
  const fmt = (n) => String(Math.round(n * 10) / 10);
  if (points.curve) return `M ${points.curve.map(([x, y]) => `${fmt(x)} ${fmt(y)}`).join(' C ').replace(/ C (.*) C (.*) C /, ' C $1, $2, ')}`;
  let d = `M ${fmt(points[0][0])} ${fmt(points[0][1])}`;
  for (let k = 1; k < points.length; k++) {
    const [x, y] = points[k];
    if (k + 1 >= points.length) {
      d += ` L ${fmt(x)} ${fmt(y)}`;
      break;
    }
    const [px, py] = points[k - 1];
    const [nx, ny] = points[k + 1];
    const r = Math.min(radius, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2);
    const ux = Math.sign(x - px);
    const uy = Math.sign(y - py);
    const vx = Math.sign(nx - x);
    const vy = Math.sign(ny - y);
    d += ` L ${fmt(x - ux * r)} ${fmt(y - uy * r)} Q ${fmt(x)} ${fmt(y)} ${fmt(x + vx * r)} ${fmt(y + vy * r)}`;
  }
  return d;
}

// ─── Labels ──────────────────────────────────────────────────────────────────

/** A label's box, roughly, for 11px text. */
export function labelBox(text, x, y) {
  const width = String(text).length * 6.2 + 4;
  return { x: x - 2, y: y - 11, width, height: 14 };
}

const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/**
 * Where each label goes: `items` [{ id, text, points }] → Map id → { x, y }
 * (the text's start and baseline). Candidates lie along the line's
 * stretches, longest first; the first clear of `boxes`, of the labels
 * placed before and of every line in `lines` (point lists) wins, else the
 * first clear of the boxes and labels, else the first.
 */
export function placeLabels(items, boxes, lines = []) {
  const solid = [...boxes.values()];
  const placed = [];
  const out = new Map();
  for (const { id, text, points } of items) {
    const candidates = [];
    const stretches = [];
    for (let k = 0; k + 1 < points.length; k++) stretches.push([points[k], points[k + 1]]);
    stretches.sort((a, b) => (Math.abs(b[1][0] - b[0][0]) + Math.abs(b[1][1] - b[0][1])) - (Math.abs(a[1][0] - a[0][0]) + Math.abs(a[1][1] - a[0][1])));
    const width = labelBox(text, 0, 0).width;
    for (const [a, b] of stretches) {
      for (const t of [0.5, 0.3, 0.7, 0.15, 0.85]) {
        const x = a[0] + (b[0] - a[0]) * t;
        const y = a[1] + (b[1] - a[1]) * t;
        if (a[0] === b[0]) candidates.push([x + 6, y + 4], [x - 6 - width, y + 4]);
        else if (a[1] === b[1]) candidates.push([x - width / 2, y - 5], [x - width / 2, y + 14]);
        else {
          // A curve's slanted piece: above or below it, then beside it, as far
          // off as its slope takes the line across the label.
          const slope = Math.abs((b[1] - a[1]) / (b[0] - a[0]));
          const rise = Math.min(60, (slope * width) / 2);
          const run = Math.min(60, 7 / slope);
          candidates.push([x - width / 2, y - 8 - rise], [x - width / 2, y + 17 + rise], [x + 6 + run, y + 4], [x - 6 - width - run, y + 4]);
        }
      }
    }
    if (!candidates.length) continue;
    const spots = candidates.map(([x, y]) => [Math.round(x), Math.round(y)]);
    const free = ([x, y]) => {
      const box = labelBox(text, x, y);
      return !solid.some((s) => overlaps(box, s)) && !placed.some((p) => overlaps(box, p));
    };
    const clear = spots.find((at) => free(at) && !lines.some((line) => lineHitsBox(line, labelBox(text, at[0], at[1]))))
      || spots.find(free) || spots[0];
    placed.push(labelBox(text, clear[0], clear[1]));
    out.set(id, { x: clear[0], y: clear[1] });
  }
  return out;
}

/** How many labels of `items` find no place (placeLabels) clear of every line and card. */
export function struckLabels(items, boxes, lines) {
  const places = placeLabels(items, boxes, lines);
  return items.filter(({ id, text }) => {
    if (!places.has(id)) return false;
    const { x, y } = places.get(id);
    const box = labelBox(text, x, y);
    return lines.some((line) => lineHitsBox(line, box)) || [...boxes.values()].some((card) => overlaps(box, card));
  }).length;
}

/** Whether a line runs through the inside of `box` (its ends may touch it). */
export function lineHitsBox(points, box) {
  const x0 = box.x;
  const x1 = box.x + box.width;
  const y0 = box.y;
  const y1 = box.y + box.height;
  for (let k = 0; k + 1 < points.length; k++) {
    const [ax, ay] = points[k];
    const [bx, by] = points[k + 1];
    // A piece wholly to one side of the box misses it; a straight one that is not, hits it.
    if ((ax <= x0 && bx <= x0) || (ax >= x1 && bx >= x1) || (ay <= y0 && by <= y0) || (ay >= y1 && by >= y1)) continue;
    if (ax === bx || ay === by) return true;
    // A slanted piece (a curve's): clip it to the box's open inside.
    const dx = bx - ax;
    const dy = by - ay;
    let ta = (x0 - ax) / dx;
    let tb = (x1 - ax) / dx;
    let t0 = Math.max(0, Math.min(ta, tb));
    let t1 = Math.min(1, Math.max(ta, tb));
    ta = (y0 - ay) / dy;
    tb = (y1 - ay) / dy;
    t0 = Math.max(t0, Math.min(ta, tb));
    t1 = Math.min(t1, Math.max(ta, tb));
    if (t1 - t0 > 1e-9) return true;
  }
  return false;
}
