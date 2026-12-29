#!/usr/bin/env node
// How long the pipeline canvas takes to route its lines, on generated
// pipelines of growing size as Arrange lays them out: the first route, and the
// route after one card moved (the cache cannot help there). Then how long
// Arrange+ takes for them, and how many lines it leaves a card in the way of.
//
//   node scripts/bench-pipeline-routing.mjs [segments …]
//
// The generator is pipeline-routing-bench.mjs's (beside this script), which
// the layout test runs too (there with the search steps and a calibrated
// time, which do not depend on how busy the machine is).

import { benchPlacing, benchRouting } from './pipeline-routing-bench.mjs';

const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0);
if (!sizes.length) sizes.push(10, 20, 30, 60, 100, 150);
const rows = benchRouting(sizes);
console.log('| Segments | Lines | First route | After move (median / max) | Cheap lines | Through a card |');
console.log('|---|---|---|---|---|---|');
for (const row of rows) {
  console.log(`| ${row.segments} | ${row.lines} | ${row.first.toFixed(1)} ms | ${row.moveMedian.toFixed(1)} / ${row.moveMax.toFixed(1)} ms | ${row.cheap} | ${row.throughCards} |`);
}

console.log('\n| Segments | Lines | Arrange+, 5 seeds (median / max) | Blocked lines |');
console.log('|---|---|---|---|');
for (const row of benchPlacing(sizes)) {
  console.log(`| ${row.segments} | ${row.lines} | ${row.median.toFixed(0)} / ${row.max.toFixed(0)} ms | ${row.blocked} |`);
}
