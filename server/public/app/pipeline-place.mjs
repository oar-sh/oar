// Where Arrange+ puts the cards: so that every line can be drawn
// as the plain curve from port to port, with no card in its way. DOM-free
// and model-free, like pipeline-layout.mjs, whose curves it measures.
//
// placeCards starts from a layout in columns (layeredLayout) and improves it
// by simulated annealing: it moves a card (or swaps two, or shifts all cards
// past a line), keeps the move when the canvas gets better, and early on
// also some that make it worse, so it gets out of dead ends. What counts, the
// weightiest first: a curve that meets a card; two cards closer than the
// gaps; a wire that does not run to the right; a card inside the frame of a
// fan-out it does not belong to; lines that cross; then short lines, straight
// ones, and a canvas about as wide as a screen.
//
// A search that leaves a curve blocked, or a route's label without a free
// place, starts again (a few times, not on a big canvas).
//
// The search is measured in steps of work, not in time: the same cards, lines
// and seed give the same places however busy the machine is, and a big canvas
// costs about as much as a middle one.

import { CURVE_CLEAR, LAYOUT_GAPS, blockedCurves, curveOf, leavingPart, seededRandom, struckLabels } from './pipeline-layout.mjs';

/** More cards than this stay in their columns: the tables below would grow too big. */
export const PLACE_MAX_CARDS = 600;

// Cards sit on this grid. A row of it is one port row, so a wire between any two ports can run straight.
const GRID_X = 20;
const GRID_Y = 22;
// The room a curve keeps to a card: more than the canvas asks for, as the curve is measured in straight pieces.
const CLEAR = 14;
const PIECES = 16; // of a curve, against cards
const COARSE = 4; // of a curve, against other curves
// The weights, in canvas units of cost.
const HIT = 2500; // a curve meets a card
const HIT_DEPTH = 6; // and per unit it runs into it
const TIGHT = 2500; // two cards closer than the gaps
const TIGHT_DEPTH = 15;
const BACKWARD = 2500; // a wire with less than the column gap to run to the right
const BACKWARD_DEPTH = 4;
const INTRUDER = 2000; // a card in a frame that is not its own
const CROSSING = 200;
const LENGTH = 0.6;
const RISE = 4; // per unit a route has less than ROUTE_DROP to go down
const ROUTE_DROP = 60;
const FLAT = 2; // a route that runs far to the side with little room to go down
const STEEP = 1; // a wire that runs far up or down with little room to the right
const BENT = 40; // a line that is not straight
const EXTENT = 1.6;
const ASPECT = 1.7; // width over height of the canvas aimed at
// The frame around a fan-out as the canvas draws it (its label above), and 20 units of room.
const FRAME = { side: 36, top: 50, bottom: 36 };
// The search.
const WORK_PER_CARD = 40000;
const WORK = { min: 150000, max: 2000000 };
const REPAIRS = 4; // more rounds, half as long and each hotter than the last, while a curve is blocked
const HEAT = { first: 1500, repair: 300, end: 8 };
// Searches from the start on, until one leaves no curve blocked and room for every label; the best of them counts.
const TRIES = { small: 3, big: 1, bigFrom: 100 };

/** What the last placeCards call did: its searches from the start on, and their steps of work. */
export const placingStats = { tries: 0, work: 0 };

/**
 * Positions for `nodes` (ids, in file order): a Map id → [x, y], whole
 * numbers. `sizeOf(id)` → { width, height }. `edges`: [{ from, to, wire,
 * fromAt, toAt, label }], a wire (out of the right side, into the left) or a
 * route (out of the bottom, into the top; its label beside it), fromAt and
 * toAt [x, y] on the card.
 * `groups`: [[id, …]] framed together. `start`: a Map id → [x, y] to begin
 * with. Another `seed` gives another placement, the same one the same.
 */
export function placeCards({ nodes, edges, sizeOf, groups = [], start, seed = 0 }) {
  Object.assign(placingStats, { tries: 0, work: 0 });
  const n = nodes.length;
  // A line from a card to itself always meets the card, wherever that lies.
  const indexOf = new Map(nodes.map((id, index) => [id, index]));
  const links = edges.filter((edge) => edge.from !== edge.to && indexOf.has(edge.from) && indexOf.has(edge.to));
  const m = links.length;
  if (n < 2 || n > PLACE_MAX_CARDS) return new Map(nodes.map((id) => [id, [...start.get(id)]]));

  const random = seededRandom(Math.imul(seed + 1, 7919));
  const pick = (count) => Math.floor(random() * count);
  const snapX = (value) => Math.round(value / GRID_X) * GRID_X;
  const snapY = (value) => Math.round(value / GRID_Y) * GRID_Y;
  const [x, y, w, h] = [0, 0, 0, 0].map(() => new Float64Array(n));
  nodes.forEach((id, i) => {
    const size = sizeOf(id);
    const at = start.get(id);
    [w[i], h[i], x[i], y[i]] = [size.width, size.height, snapX(at[0]), snapY(at[1])];
  });
  const lines = links.map((edge) => ({
    a: indexOf.get(edge.from), b: indexOf.get(edge.to), wire: Boolean(edge.wire),
    ax: edge.fromAt[0], ay: edge.fromAt[1], bx: edge.toAt[0], by: edge.toAt[1], label: edge.label || '',
  }));
  const linesOf = nodes.map(() => []);
  lines.forEach((line, k) => { linesOf[line.a].push(k); linesOf[line.b].push(k); });
  let work = 0;

  // ─── The cost of one thing ───

  // Every curve as PIECES straight pieces, and the box around them.
  const ROW = (PIECES + 1) * 2;
  const points = new Float64Array(m * ROW);
  const around = new Float64Array(m * 4); // left, top, right, bottom
  const leaving = new Uint8Array(m); // the pieces at either end that may be close to the card there
  const weights = Array.from({ length: PIECES + 1 }, (_, i) => {
    const t = i / PIECES;
    const u = 1 - t;
    return [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
  });
  const drawCurve = (k) => {
    work += 4;
    const line = lines[k];
    const x0 = x[line.a] + line.ax;
    const y0 = y[line.a] + line.ay;
    const x3 = x[line.b] + line.bx;
    const y3 = y[line.b] + line.by;
    // As curveOf (pipeline-layout.mjs) bends them.
    const bend = line.wire ? Math.max(40, Math.abs(x3 - x0) / 2) : 0;
    const drop = line.wire ? 0 : 60;
    leaving[k] = Math.ceil(PIECES * leavingPart([0, 0], [bend, drop]));
    let left = Infinity;
    let right = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;
    for (let i = 0, o = k * ROW; i <= PIECES; i++, o += 2) {
      const c = weights[i];
      const px = c[0] * x0 + c[1] * (x0 + bend) + c[2] * (x3 - bend) + c[3] * x3;
      const py = c[0] * y0 + c[1] * (y0 + drop) + c[2] * (y3 - drop) + c[3] * y3;
      points[o] = px;
      points[o + 1] = py;
      if (px < left) left = px;
      if (px > right) right = px;
      if (py < top) top = py;
      if (py > bottom) bottom = py;
    }
    const q = k * 4;
    around[q] = left;
    around[q + 1] = top;
    around[q + 2] = right;
    around[q + 3] = bottom;
  };

  const hitCost = (k, i) => {
    const line = lines[k];
    // At its own two cards a curve starts and ends on the edge; past its first pieces it can still turn back to them.
    const first = i === line.a ? leaving[k] : 0;
    const last = PIECES - (i === line.b ? leaving[k] : 0);
    const room = i === line.a || i === line.b ? CURVE_CLEAR + 1 : CLEAR;
    const x0 = x[i] - room;
    const x1 = x[i] + w[i] + room;
    const y0 = y[i] - room;
    const y1 = y[i] + h[i] + room;
    const q = k * 4;
    if (around[q] >= x1 || around[q + 2] <= x0 || around[q + 1] >= y1 || around[q + 3] <= y0) return 0;
    work += 3;
    let deepest = 0;
    for (let s = first, o = k * ROW + first * 2; s < last; s++, o += 2) {
      const ax = points[o];
      const ay = points[o + 1];
      const bx = points[o + 2];
      const by = points[o + 3];
      if ((ax <= x0 && bx <= x0) || (ax >= x1 && bx >= x1) || (ay <= y0 && by <= y0) || (ay >= y1 && by >= y1)) continue;
      // The part of the piece inside the card, t0 to t1; its middle says how deep.
      let t0 = 0;
      let t1 = 1;
      const dx = bx - ax;
      const dy = by - ay;
      if (dx !== 0) {
        const p = (x0 - ax) / dx;
        const r = (x1 - ax) / dx;
        t0 = Math.max(t0, Math.min(p, r));
        t1 = Math.min(t1, Math.max(p, r));
      }
      if (dy !== 0) {
        const p = (y0 - ay) / dy;
        const r = (y1 - ay) / dy;
        t0 = Math.max(t0, Math.min(p, r));
        t1 = Math.min(t1, Math.max(p, r));
      }
      if (t1 - t0 <= 1e-9) continue;
      const mx = ax + dx * (t0 + t1) / 2;
      const my = ay + dy * (t0 + t1) / 2;
      deepest = Math.max(deepest, Math.min(mx - x0, x1 - mx, my - y0, y1 - my));
    }
    return deepest > 1e-6 ? HIT + HIT_DEPTH * deepest : 0;
  };

  const STRIDE = (PIECES / COARSE) * 2;
  const crossingsOf = (j, k) => {
    const p = j * 4;
    const r = k * 4;
    if (around[p] >= around[r + 2] || around[p + 2] <= around[r] || around[p + 1] >= around[r + 3] || around[p + 3] <= around[r + 1]) return 0;
    work += 3;
    let count = 0;
    for (let s = 0, o = j * ROW; s < COARSE; s++, o += STRIDE) {
      const ax = points[o];
      const ay = points[o + 1];
      const bx = points[o + STRIDE];
      const by = points[o + STRIDE + 1];
      for (let t = 0, q = k * ROW; t < COARSE; t++, q += STRIDE) {
        const cx = points[q];
        const cy = points[q + 1];
        const dx = points[q + STRIDE];
        const dy = points[q + STRIDE + 1];
        const c = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        const d = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
        if (c * d >= 0) continue;
        const a = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
        const b = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
        if (a * b < 0) count++;
      }
    }
    return count;
  };

  const lineCost = (k) => {
    const line = lines[k];
    const dx = x[line.b] + line.bx - x[line.a] - line.ax;
    const dy = y[line.b] + line.by - y[line.a] - line.ay;
    const wide = Math.abs(dx);
    const tall = Math.abs(dy);
    let cost = LENGTH * Math.sqrt(dx * dx + dy * dy);
    if (line.wire) {
      if (dx < LAYOUT_GAPS.column) cost += BACKWARD + (LAYOUT_GAPS.column - dx) * BACKWARD_DEPTH;
      cost += STEEP * Math.max(0, tall - 1.5 * Math.max(dx, 0)) + BENT * Math.min(1, tall / (2 * GRID_Y));
    } else {
      if (dy < ROUTE_DROP) cost += (ROUTE_DROP - dy) * RISE;
      cost += FLAT * Math.max(0, 0.3 * wide - dy) + BENT * Math.min(1, wide / (2 * GRID_X));
    }
    return cost;
  };

  const tightCost = (i, j) => {
    const apartX = Math.max(x[i] - x[j] - w[j], x[j] - x[i] - w[i]);
    const apartY = Math.max(y[i] - y[j] - h[j], y[j] - y[i] - h[i]);
    const missing = Math.min(LAYOUT_GAPS.column - apartX, LAYOUT_GAPS.row - apartY);
    return missing > 0 ? TIGHT + missing * TIGHT_DEPTH : 0;
  };

  const extentCost = () => {
    let left = Infinity;
    let right = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;
    for (let i = 0; i < n; i++) {
      if (x[i] < left) left = x[i];
      if (y[i] < top) top = y[i];
      if (x[i] + w[i] > right) right = x[i] + w[i];
      if (y[i] + h[i] > bottom) bottom = y[i] + h[i];
    }
    const wide = right - left;
    const tall = (bottom - top) * ASPECT;
    return EXTENT * (Math.max(wide, tall) + 0.3 * Math.min(wide, tall));
  };

  const frames = groups
    .map((ids) => [...new Set(ids.map((id) => indexOf.get(id)).filter((i) => i !== undefined))])
    .filter((members) => members.length > 1);
  const isMember = frames.map((members) => {
    const flags = new Uint8Array(n);
    for (const i of members) flags[i] = 1;
    return flags;
  });
  const intruderCost = (frame, cardX, cardY, i) => {
    const deep = Math.min(frame.right - cardX, cardX + w[i] - frame.left, frame.bottom - cardY, cardY + h[i] - frame.top);
    return deep > 0 ? INTRUDER + 5 * deep : 0;
  };
  const frameOf = (f) => {
    const frame = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity, cost: 0 };
    for (const i of frames[f]) {
      frame.left = Math.min(frame.left, x[i] - FRAME.side);
      frame.top = Math.min(frame.top, y[i] - FRAME.top);
      frame.right = Math.max(frame.right, x[i] + w[i] + FRAME.side);
      frame.bottom = Math.max(frame.bottom, y[i] + h[i] + FRAME.bottom);
    }
    frame.cost = 0.5 * (frame.right - frame.left + frame.bottom - frame.top);
    for (let i = 0; i < n; i++) if (!isMember[f][i]) frame.cost += intruderCost(frame, x[i], y[i], i);
    work += n / 8;
    return frame;
  };

  // ─── The costs as they stand, and their sums per card and per line ───

  const hits = new Float64Array(m * n); // line × card
  const crossed = new Uint8Array(m * m); // line × line
  const tight = new Float64Array(n * n); // card × card
  const own = new Float64Array(m); // per line: its length and direction
  const hitsOfLine = new Float64Array(m);
  const hitsOfCard = new Float64Array(n);
  const crossedOfLine = new Float64Array(m);
  const tightOfCard = new Float64Array(n);
  let extent = extentCost();
  let framed = frames.map((_, f) => frameOf(f));
  let cost = extent + framed.reduce((sum, frame) => sum + frame.cost, 0);
  for (let k = 0; k < m; k++) drawCurve(k);
  for (let k = 0; k < m; k++) {
    own[k] = lineCost(k);
    cost += own[k];
    for (let i = 0; i < n; i++) {
      const value = hitCost(k, i);
      if (!value) continue;
      hits[k * n + i] = value;
      hitsOfLine[k] += value;
      hitsOfCard[i] += value;
      cost += value;
    }
    for (let j = 0; j < k; j++) {
      const count = crossingsOf(k, j);
      if (!count) continue;
      crossed[k * m + j] = count;
      crossed[j * m + k] = count;
      crossedOfLine[k] += count;
      crossedOfLine[j] += count;
      cost += CROSSING * count;
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      const value = tightCost(i, j);
      if (!value) continue;
      tight[i * n + j] = value;
      tight[j * n + i] = value;
      tightOfCard[i] += value;
      tightOfCard[j] += value;
      cost += value;
    }
  }

  // ─── A move ───

  const oldX = new Float64Array(n);
  const oldY = new Float64Array(n);
  const newHits = new Float64Array(m * n);
  const newCrossed = new Uint8Array(m * m);
  const oldPoints = new Float64Array(m * ROW);
  const oldAround = new Float64Array(m * 4);
  const cardMoves = new Uint8Array(n);
  const lineMoves = new Uint8Array(m);
  let best = cost;
  const bestX = x.slice();
  const bestY = y.slice();

  // `cards` lie at their new places (x, y), the old ones in oldX, oldY. The
  // move stays if it costs at most `allowed` more; else everything goes back.
  // Cheap costs come first, so most bad moves end early.
  const settle = (cards, allowed) => {
    const moved = [];
    for (const i of cards) cardMoves[i] = 1;
    for (const i of cards) {
      for (const k of linesOf[i]) {
        if (lineMoves[k]) continue;
        lineMoves[k] = 1;
        moved.push(k);
      }
    }
    const nextExtent = extentCost();
    let delta = nextExtent - extent;
    const nextFramed = framed.map((frame, f) => {
      if (cards.some((i) => isMember[f][i])) return frameOf(f);
      let next = frame.cost;
      for (const i of cards) next += intruderCost(frame, x[i], y[i], i) - intruderCost(frame, oldX[i], oldY[i], i);
      return next === frame.cost ? frame : { ...frame, cost: next };
    });
    framed.forEach((frame, f) => { delta += nextFramed[f].cost - frame.cost; });
    // Take off what the cards and their lines cost before (a pair of moved ones once).
    cards.forEach((i, p) => {
      delta -= tightOfCard[i] + hitsOfCard[i];
      for (let r = 0; r < p; r++) delta += tight[i * n + cards[r]];
      for (const k of moved) delta += hits[k * n + i];
    });
    moved.forEach((k, p) => {
      delta -= own[k] + hitsOfLine[k] + CROSSING * crossedOfLine[k];
      for (let r = 0; r < p; r++) delta += CROSSING * crossed[k * m + moved[r]];
    });
    work += 4 + (n + frames.length * 2 + (cards.length + moved.length) ** 2) / 8;

    // Add what they cost now.
    let drawn = 0;
    const tryOut = () => {
      if (delta > allowed) return false;
      for (const i of cards) {
        for (let j = 0; j < n; j++) if (!cardMoves[j] || j < i) delta += tightCost(i, j);
        work += n / 8;
        if (delta > allowed) return false;
      }
      for (const k of moved) delta += lineCost(k);
      if (delta > allowed) return false;
      for (const i of cards) {
        const [left, top, right, bottom] = [x[i] - CLEAR, y[i] - CLEAR, x[i] + w[i] + CLEAR, y[i] + h[i] + CLEAR];
        for (let k = 0, q = 0; k < m; k++, q += 4) {
          if (lineMoves[k]) continue;
          const apart = around[q] >= right || around[q + 2] <= left || around[q + 1] >= bottom || around[q + 3] <= top;
          delta += newHits[k * n + i] = apart ? 0 : hitCost(k, i);
        }
        work += m / 8;
        if (delta > allowed) return false;
      }
      for (const k of moved) {
        oldPoints.set(points.subarray(k * ROW, (k + 1) * ROW), k * ROW);
        oldAround.set(around.subarray(k * 4, (k + 1) * 4), k * 4);
        drawCurve(k);
        drawn++;
        const [left, top, right, bottom] = [around[k * 4] - CLEAR, around[k * 4 + 1] - CLEAR, around[k * 4 + 2] + CLEAR, around[k * 4 + 3] + CLEAR];
        for (let i = 0; i < n; i++) {
          const apart = x[i] >= right || x[i] + w[i] <= left || y[i] >= bottom || y[i] + h[i] <= top;
          delta += newHits[k * n + i] = apart ? 0 : hitCost(k, i);
        }
        work += n / 8;
        if (delta > allowed) return false;
      }
      for (const k of moved) {
        const [left, top, right, bottom] = [around[k * 4], around[k * 4 + 1], around[k * 4 + 2], around[k * 4 + 3]];
        for (let j = 0, q = 0; j < m; j++, q += 4) {
          if (lineMoves[j] && j >= k) continue;
          const apart = around[q] >= right || around[q + 2] <= left || around[q + 1] >= bottom || around[q + 3] <= top;
          delta += CROSSING * (newCrossed[k * m + j] = apart ? 0 : crossingsOf(k, j));
        }
        work += m / 8;
        if (delta > allowed) return false;
      }
      return true;
    };
    const stays = tryOut();
    if (stays) {
      cost += delta;
      extent = nextExtent;
      framed = nextFramed;
      const setHit = (k, i) => {
        const change = newHits[k * n + i] - hits[k * n + i];
        if (!change) return;
        hits[k * n + i] = newHits[k * n + i];
        hitsOfLine[k] += change;
        hitsOfCard[i] += change;
      };
      for (const i of cards) {
        for (let j = 0; j < n; j++) {
          if (j === i) continue;
          const value = tightCost(i, j);
          const change = value - tight[i * n + j];
          if (!change) continue;
          tight[i * n + j] = value;
          tight[j * n + i] = value;
          tightOfCard[i] += change;
          tightOfCard[j] += change;
        }
        for (let k = 0; k < m; k++) if (!lineMoves[k]) setHit(k, i);
      }
      for (const k of moved) {
        own[k] = lineCost(k);
        for (let i = 0; i < n; i++) setHit(k, i);
        for (let j = 0; j < m; j++) {
          if (lineMoves[j] && j >= k) continue;
          const change = newCrossed[k * m + j] - crossed[k * m + j];
          if (!change) continue;
          crossed[k * m + j] = newCrossed[k * m + j];
          crossed[j * m + k] = newCrossed[k * m + j];
          crossedOfLine[k] += change;
          crossedOfLine[j] += change;
        }
      }
      work += (cards.length + moved.length) * (n + m) / 8;
      if (cost < best - 0.01) {
        best = cost;
        bestX.set(x);
        bestY.set(y);
      }
    } else {
      for (let p = 0; p < drawn; p++) {
        const k = moved[p];
        points.set(oldPoints.subarray(k * ROW, (k + 1) * ROW), k * ROW);
        around.set(oldAround.subarray(k * 4, (k + 1) * 4), k * 4);
      }
      for (const i of cards) {
        x[i] = oldX[i];
        y[i] = oldY[i];
      }
    }
    for (const i of cards) cardMoves[i] = 0;
    for (const k of moved) lineMoves[k] = 0;
  };

  const put = (i, nextX, nextY) => {
    oldX[i] = x[i];
    oldY[i] = y[i];
    x[i] = nextX;
    y[i] = nextY;
  };

  // All cards from one card's left (or top) edge on, closer together or further apart.
  const shift = (i, allowed) => {
    const across = random() < 0.5;
    const by = (1 + pick(6)) * (random() < 0.6 ? -1 : 1);
    const from = across ? x[i] : y[i];
    const cards = [];
    for (let j = 0; j < n; j++) if ((across ? x[j] : y[j]) >= from) cards.push(j);
    if (cards.length === n) return;
    for (const j of cards) put(j, x[j] + (across ? by * GRID_X : 0), y[j] + (across ? 0 : by * GRID_Y));
    settle(cards, allowed);
  };

  // A place beside the other end of one of the card's lines, where that line runs well.
  const beside = (i) => {
    const line = lines[linesOf[i][pick(linesOf[i].length)]];
    const other = line.a === i ? line.b : line.a;
    const sign = line.b === i ? 1 : -1;
    if (line.wire) {
      const run = LAYOUT_GAPS.column + pick(5) * 2 * GRID_X;
      return [
        sign > 0 ? x[other] + w[other] + run : x[other] - w[i] - run,
        y[other] + sign * (line.ay - line.by) + (random() < 0.4 ? 0 : (random() * 2 - 1) * 400),
      ];
    }
    const drop = ROUTE_DROP + pick(6) * GRID_Y;
    return [
      x[other] + (random() < 0.4 ? 0 : (random() * 2 - 1) * 700),
      sign > 0 ? y[other] + h[other] + drop : y[other] - h[i] - drop,
    ];
  };

  // ─── The search ───

  const putAll = (toX, toY) => {
    const away = [];
    for (let i = 0; i < n; i++) if (x[i] !== toX[i] || y[i] !== toY[i]) away.push(i);
    for (const i of away) put(i, toX[i], toY[i]);
    if (away.length) settle(away, Infinity);
  };

  const search = (budget, heat, focus) => {
    const begin = work;
    let blocked = [];
    let listed = -Infinity;
    for (let turn = 0; work - begin < budget; turn++) {
      const done = (work - begin) / budget;
      const allowed = -heat * (HEAT.end / heat) ** done * Math.log(1 - random());
      let i = pick(n);
      // Now and then a card that has to do with a blocked curve: the card in its way, or one it runs between.
      if (random() < focus) {
        if (turn - listed > 200) {
          listed = turn;
          blocked = [];
          for (let k = 0; k < m; k++) if (hitsOfLine[k] > 1) for (let j = 0; j < n; j++) if (hits[k * n + j]) blocked.push([k, j]);
        }
        if (blocked.length) {
          const [k, j] = blocked[pick(blocked.length)];
          i = [j, lines[k].a, lines[k].b][pick(3)];
        }
      }
      work += 1;
      const kind = random();
      if (kind < Math.min(0.03, 20 / (n * n))) {
        shift(i, allowed);
      } else if (kind < 0.55 || (kind < 0.85 && !linesOf[i].length)) {
        const reach = 40 + 900 * (1 - done) ** 2;
        const way = random();
        const nextX = way < 0.3 ? x[i] : snapX(x[i] + (random() * 2 - 1) * reach);
        const nextY = way >= 0.3 && way < 0.6 ? y[i] : snapY(y[i] + (random() * 2 - 1) * reach);
        if (nextX === x[i] && nextY === y[i]) continue;
        put(i, nextX, nextY);
        settle([i], allowed);
      } else if (kind < 0.85) {
        const [nextX, nextY] = beside(i);
        put(i, snapX(nextX), snapY(nextY));
        settle([i], allowed);
      } else {
        const j = pick(n);
        if (j === i) continue;
        const [toX, toY] = [x[j], y[j]];
        put(j, x[i], y[i]);
        put(i, toX, toY);
        settle([i, j], allowed);
      }
    }
    putAll(bestX, bestY);
  };

  // As the canvas checks and draws it: the curves a card is in the way of, and the labels without a free place.
  const judge = () => {
    const boxes = new Map(nodes.map((_, i) => [i, { x: x[i], y: y[i], width: w[i], height: h[i] }]));
    const drawn = lines.map((line) => ({
      from: [x[line.a] + line.ax, y[line.a] + line.ay],
      to: [x[line.b] + line.bx, y[line.b] + line.by],
      fromDir: line.wire ? 'right' : 'down',
      toDir: line.wire ? 'right' : 'down',
      label: line.label,
    }));
    const blocked = blockedCurves([...boxes.values()], drawn).length;
    if (blocked) return { blocked, struck: 0 };
    const curves = drawn.map(curveOf);
    const labels = drawn.flatMap(({ label }, id) => (label ? [{ id, text: label, points: curves[id] }] : []));
    return { blocked, struck: struckLabels(labels, boxes, curves) };
  };

  const [startX, startY] = [x.slice(), y.slice()];
  const budget = Math.min(WORK.max, Math.max(WORK.min, n * WORK_PER_CARD));
  const tries = n < TRIES.bigFrom ? TRIES.small : TRIES.big;
  let kept = null;
  for (let t = 0; t < tries; t++) {
    placingStats.tries = t + 1;
    if (t) {
      putAll(startX, startY);
      best = cost;
      bestX.set(x);
      bestY.set(y);
    }
    search(budget, HEAT.first, 0.25);
    let flaws = judge();
    for (let round = 1; round <= REPAIRS && flaws.blocked; round++) {
      search(budget / 2, HEAT.repair * round, 0.5);
      flaws = judge();
    }
    if (!kept || flaws.blocked < kept.blocked || (flaws.blocked === kept.blocked && flaws.struck < kept.struck)) kept = { ...flaws, x: x.slice(), y: y.slice() };
    if (!kept.blocked && !kept.struck) break;
  }

  placingStats.work = work;
  const left = Math.min(...kept.x) - LAYOUT_GAPS.margin;
  const top = Math.min(...kept.y) - LAYOUT_GAPS.margin;
  return new Map(nodes.map((id, i) => [id, [kept.x[i] - left, kept.y[i] - top]]));
}
