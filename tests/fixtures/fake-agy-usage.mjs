// A stand-in for `agy usage --json` in tests ("Check quota now" on the
// Gemini usage card). No network, no real binary; the figures are made up,
// in the shape agy 1.5.24 answers:
//   { command: { data: { groups: [{ description, buckets: [
//       { id, name, window, remaining_fraction, reset_time } ] }] } } }
//
// Since agy 1.5.28 a bucket leaves out remaining_fraction/remaining_amount it
// has no data for, and a count-based bucket carries remaining_amount instead.
//
// FAKE_AGY_USAGE: plus (default, one weekly bucket) | two (two buckets) |
//                 count (1.5.28+: a count-based bucket with remaining_amount
//                 and no fraction, beside a fraction bucket) |
//                 empty (no bucket) | garbage (not JSON) | fail (exit 1 with
//                 a token-looking line on stderr) | hang (never ends)
// FAKE_AGY_LOG:   a file the fake appends one JSON line to per run (argv and
//                 the env names it saw, no values but the update switch and HOME)
import fs from 'node:fs';

const args = process.argv.slice(2);
const logFile = String(process.env.FAKE_AGY_LOG || '');
if (logFile) {
  fs.appendFileSync(logFile, `${JSON.stringify({
    argv: args,
    home: process.env.HOME ?? null,
    autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
    names: Object.keys(process.env).filter((name) => /^(GEMINI_|GOOGLE_|CLOUDSDK_|OAR_)/i.test(name)).sort(),
  })}\n`);
}
if (JSON.stringify(args) !== JSON.stringify(['usage', '--json'])) {
  process.stderr.write(`fake agy: bad args ${JSON.stringify(args)}\n`);
  process.exit(3);
}
if (Object.keys(process.env).some((name) => /^(GEMINI_|GOOGLE_|CLOUDSDK_|OAR_)/i.test(name))
  || process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') {
  process.stderr.write('fake agy: environment breaks the limits\n');
  process.exit(4);
}

const bucket = (id, name, remaining, reset) => ({ id, name, window: 'weekly', remaining_fraction: remaining, reset_time: reset });
const scenario = String(process.env.FAKE_AGY_USAGE || 'plus');
switch (scenario) {
  case 'two':
    process.stdout.write(JSON.stringify({ command: { data: { groups: [
      { description: 'Sample plan limits.', buckets: [bucket('gemini-weekly', 'Weekly', 0.42, '2031-01-08T00:00:00Z'), bucket('gemini-daily', 'Daily', 0.9, '2031-01-02T00:00:00Z')] },
    ] } } }));
    break;
  case 'count':
    process.stdout.write(JSON.stringify({ command: { data: { groups: [
      { description: 'Sample plan limits.', buckets: [
        bucket('gemini-weekly', 'Weekly', 0.42, '2031-01-08T00:00:00Z'),
        { id: 'sample-requests', name: 'Sample requests', window: 'daily', remaining_amount: 12, reset_time: '2031-01-02T00:00:00Z' },
      ] },
    ] } } }));
    break;
  case 'empty':
    process.stdout.write(JSON.stringify({ command: { data: { groups: [] } } }));
    break;
  case 'garbage':
    process.stdout.write('Usage: not json\n');
    break;
  case 'fail':
    process.stderr.write('error: refresh failed ya29.fakefakefakefakefakefakefake\n');
    process.exit(1);
    break;
  case 'hang':
    setInterval(() => {}, 1000);
    break;
  default:
    process.stdout.write(JSON.stringify({ command: { data: { groups: [
      { description: 'Plus has a weekly limit.', buckets: [bucket('gemini-weekly', 'Gemini weekly', 0.375, '2031-01-08T00:00:00Z')] },
    ] } } }));
}
