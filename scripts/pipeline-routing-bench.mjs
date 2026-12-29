// Generated pipelines for timing the canvas's routing and Arrange
// (bench-pipeline-routing.mjs, server/public/app/pipeline-layout.test.mjs).
// Not loaded by the app, and not in the package.

import { parsePipelineText } from '../shared/pipeline-format.mjs';
import { pipelineSchema } from '../server/routes/pipeline-routes.mjs';
import { blockedLines, nodeSize, routeCanvas } from '../server/public/app/pipeline-canvas.mjs';
import { arrangedPositions, clearPositions, drawnLines } from '../server/public/app/pipeline-model-edit.mjs';
import { lineHitsBox, routingStats } from '../server/public/app/pipeline-layout.mjs';

/** A small deterministic random source (mulberry32). */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The text of a pipeline with `count` segments: agent steps with one to
 * three outputs, each wired from one or two of the ten segments before it
 * (now and then from one further back), and every seventh a gate whose
 * route goes on to a later segment. About 1.5 lines per segment.
 */
export function generatedPipelineText(count, seed = 1) {
  const next = random(seed);
  const lines = ['---', 'pipeline: bench', 'inputs:', '  - { name: id, type: text }', 'segments:'];
  const outputs = [];
  for (let n = 0; n < count; n++) {
    const key = `s${n}`;
    const gate = n > 0 && n % 7 === 0 && n + 2 < count;
    const pick = () => {
      const back = next() < 0.15 ? 1 + Math.floor(next() * Math.min(n, 30)) : 1 + Math.floor(next() * Math.min(n, 10));
      const from = n - back;
      return `${outputs[from].key}.${outputs[from].names[Math.floor(next() * outputs[from].names.length)]}`;
    };
    const inputs = n === 0 ? ['in0: inputs.id'] : [`in0: ${pick()}`];
    if (n > 1 && next() < 0.5) inputs.push(`in1: ${pick()}`);
    lines.push(`  ${key}:`);
    if (gate) {
      lines.push('    type: owner_gate', `    inputs: { ${inputs.join(', ')} }`, '    options: [Go, Stop]', `    on: { Go: s${n + 2} }`);
      outputs.push({ key, names: ['choice', 'note'] });
      continue;
    }
    const names = Array.from({ length: 1 + Math.floor(next() * 3) }, (_, i) => `out${i}`);
    lines.push('    type: agent', `    inputs: { ${inputs.join(', ')} }`, `    outputs: [${names.map((name) => `{ name: ${name}, type: text }`).join(', ')}]`);
    outputs.push({ key, names });
  }
  lines.push('---', '');
  return lines.join('\n');
}

/**
 * Positions by hand, scattered: each card at a random place on a field about
 * twice as wide as an arranged one, at least `gap` units clear of every other card.
 */
export function scatteredPositions(model, schema, seed = 1, gap = 30) {
  const next = random(seed);
  const sizes = new Map([...arrangedPositions(model, schema).keys()].map((key) => [key, nodeSize(model, schema, key)]));
  const area = [...sizes.values()].reduce((sum, size) => sum + (size.width + gap) * (size.height + gap), 0);
  const width = Math.sqrt(area * 4 * 1.6);
  const height = width / 1.6;
  const placed = [];
  const positions = new Map();
  for (const [key, size] of sizes) {
    let at = null;
    for (let tries = 0; tries < 400 && !at; tries++) {
      const x = Math.round(next() * width);
      const y = Math.round(next() * height);
      if (placed.every((p) => x + size.width + gap <= p.x || p.x + p.width + gap <= x || y + size.height + gap <= p.y || p.y + p.height + gap <= y)) at = [x, y];
    }
    if (!at) at = [Math.round(width + placed.length * (size.width + gap)), 0];
    placed.push({ x: at[0], y: at[1], width: size.width, height: size.height });
    positions.set(key, at);
  }
  return positions;
}

const now = () => globalThis.performance.now();

/**
 * A fixed piece of pure computation, about as long as one move of a
 * 60-segment pipeline routes: the ms it took. A time divided by it says how
 * slow the router is, not how slow or busy the machine is at that moment.
 */
export function calibrationLoop() {
  const cells = new Float64Array(1 << 16);
  let a = 1;
  const started = now();
  for (let n = 0; n < 24000000; n++) {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    const at = a >>> 16;
    cells[at] = cells[(at * 7 + 1) & 0xffff] + (a & 255);
  }
  return now() - started;
}

/**
 * For each size: { segments, lines, first, moveMedian, moveMax } in ms,
 * with `cheap` (lines of the first route that took the cheap way),
 * `throughCards` (lines of it that run through a card), `moveSteps` (the
 * search steps of the move that took the most) and `moveCheap` (lines that
 * took the cheap way, summed over the moves: above 0, a move gave up early
 * and its steps are fewer than the search needs).
 * `moves` cards are moved one at a time (each by 30 units), each a fresh route.
 * `scattered`: a seed for scatteredPositions instead of Arrange's layout
 * (Arrange+'s places leave nothing to route).
 * `calibrated`: calibrationLoop runs before each move and after the last, and
 * the row gets `moveRatio`: a move's time over the mean of the two loops
 * around it, the smallest of the moves (the one the machine disturbed least).
 * `budget`: routeCanvas's ({ budgetMs, budgetSteps }; default: the router's
 * own). With budgetMs Infinity no route stops for the time it took, and
 * `cheap`, `moveSteps` and `moveCheap` are the same on every machine.
 */
export function benchRouting(sizes, { moves = 9, scattered = 0, calibrated = false, budget = {} } = {}) {
  const schema = JSON.parse(JSON.stringify(pipelineSchema()));
  const rows = [];
  for (const segments of sizes) {
    const model = parsePipelineText(generatedPipelineText(segments)).model;
    const positions = scattered ? scatteredPositions(model, schema, scattered) : arrangedPositions(model, schema);
    let started = now();
    const routed = routeCanvas(model, schema, positions, budget);
    const first = now() - started;
    const cheap = routingStats.cheap;
    const lines = [...routed.wires.values(), ...routed.routes.map((route) => route.points)];
    const throughCards = lines.filter((points) => [...routed.boxes.values()].some((box) => lineHitsBox(points, box))).length;
    const nodes = [...positions.keys()];
    const times = [];
    const ratios = [];
    let moveSteps = 0;
    let moveCheap = 0;
    let loop = calibrated ? calibrationLoop() : 0;
    for (let m = 0; m < moves; m++) {
      const node = nodes[(m * 7 + 3) % nodes.length];
      const moved = new Map(positions);
      const [x, y] = moved.get(node);
      moved.set(node, [x + 30 * (m + 1), y + 30]);
      started = now();
      routeCanvas(model, schema, moved, budget);
      const time = now() - started;
      times.push(time);
      moveSteps = Math.max(moveSteps, routingStats.steps);
      moveCheap += routingStats.cheap;
      if (!calibrated) continue;
      const before = loop;
      loop = calibrationLoop();
      ratios.push(time / ((before + loop) / 2));
    }
    times.sort((a, b) => a - b);
    rows.push({ segments, lines: lines.length, cheap, throughCards, first, moveMedian: times[times.length >> 1], moveMax: times[times.length - 1], moveSteps, moveCheap, ...(calibrated ? { moveRatio: Math.min(...ratios) } : {}) });
  }
  return rows;
}

/** For each size, over `seeds` seeds of Arrange+: { segments, lines, median, max } in ms, with `blocked` (lines with a card in their way, summed). */
export function benchPlacing(sizes, { seeds = 5 } = {}) {
  const schema = JSON.parse(JSON.stringify(pipelineSchema()));
  return sizes.map((segments) => {
    const model = parsePipelineText(generatedPipelineText(segments)).model;
    let blocked = 0;
    const times = [];
    for (let seed = 0; seed < seeds; seed++) {
      const started = now();
      const positions = clearPositions(model, schema, { seed });
      times.push(now() - started);
      blocked += blockedLines(model, schema, positions);
    }
    times.sort((a, b) => a - b);
    return { segments, lines: drawnLines(model, schema).length, median: times[times.length >> 1], max: times[times.length - 1], blocked };
  });
}
