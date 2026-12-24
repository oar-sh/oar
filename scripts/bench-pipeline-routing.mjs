#!/usr/bin/env node
// How long the pipeline canvas takes to route its lines, on generated
// pipelines of growing size: Arrange's positions, the first route, and the
// route after one card moved (the cache cannot help there).
//
//   node scripts/bench-pipeline-routing.mjs [segments …]
//
// The generator is pipeline-routing-bench.mjs's (beside this script), which
// the layout test runs too.

import { benchRouting } from './pipeline-routing-bench.mjs';

const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0);
const rows = benchRouting(sizes.length ? sizes : [10, 20, 30, 60, 100, 150]);
console.log('| Segments | Lines | First route | After move (median / max) | Cheap lines | Through a card |');
console.log('|---|---|---|---|---|---|');
for (const row of rows) {
  console.log(`| ${row.segments} | ${row.lines} | ${row.first.toFixed(1)} ms | ${row.moveMedian.toFixed(1)} / ${row.moveMax.toFixed(1)} ms | ${row.cheap} | ${row.throughCards} |`);
}
