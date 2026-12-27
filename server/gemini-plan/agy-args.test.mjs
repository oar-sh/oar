import test from 'node:test';
import assert from 'node:assert/strict';

import { AGY_FORBIDDEN_FLAGS, assertAgyArgs, buildAgyArgs } from './agy-args.mjs';

test('acp and login always carry --disable-telemetry', () => {
  assert.deepEqual(buildAgyArgs({ mode: 'acp' }), ['acp', '--disable-telemetry']);
  assert.deepEqual(buildAgyArgs({ mode: 'login' }), ['acp', '--login', '--disable-telemetry']);
});

test('agy usage is refused with a clear code, built or handed in', () => {
  for (const run of [() => buildAgyArgs({ mode: 'usage' }), () => assertAgyArgs(['usage', '--json']),
    () => assertAgyArgs(['usage', '--json', '--disable-telemetry']), () => assertAgyArgs(['USAGE'])]) {
    assert.throws(run, (error) => error.code === 'gemini-plan.usage_disabled' && /telemetry off/.test(error.message));
  }
});

test('a quota check (the owner\'s click) is exactly usage --json, and nothing else gets through with it', () => {
  assert.deepEqual(buildAgyArgs({ mode: 'usage', quotaCheck: true }), ['usage', '--json']);
  assert.deepEqual(buildAgyArgs({ mode: 'usage', quotaCheck: true, geminiDir: '/home/dev/h' }), ['usage', '--json'], 'usage takes no --gemini-dir');
  assert.deepEqual(assertAgyArgs(['usage', '--json'], { quotaCheck: true }), ['usage', '--json']);
  for (const args of [['usage'], ['usage', '--json', '--verbose'], ['usage', '--json', '--remote-control'], ['USAGE', '--json']]) {
    assert.throws(() => assertAgyArgs(args, { quotaCheck: true }), (error) => error.code === 'gemini-plan.usage_disabled' || /forbidden/.test(error.message), JSON.stringify(args));
  }
  // The mark is a boolean true, not any truthy value.
  assert.throws(() => buildAgyArgs({ mode: 'usage', quotaCheck: 'yes' }), (error) => error.code === 'gemini-plan.usage_disabled');
  assert.throws(() => assertAgyArgs(['usage', '--json'], { quotaCheck: 1 }), (error) => error.code === 'gemini-plan.usage_disabled');
  // acp keeps its telemetry rule with the mark set.
  assert.throws(() => assertAgyArgs(['acp'], { quotaCheck: true }), /without --disable-telemetry/);
});

test('--gemini-dir is added to acp and login, absolute paths only', () => {
  assert.deepEqual(buildAgyArgs({ mode: 'acp', geminiDir: '/home/dev/.oar/data/gemini-plan/home' }),
    ['acp', '--disable-telemetry', '--gemini-dir', '/home/dev/.oar/data/gemini-plan/home']);
  assert.deepEqual(buildAgyArgs({ mode: 'login', geminiDir: 'C:\\oar\\gemini-plan\\home' }), // platform-agnostic: a string check
    ['acp', '--login', '--disable-telemetry', '--gemini-dir', 'C:\\oar\\gemini-plan\\home']); // platform-agnostic: a string check
  assert.throws(() => buildAgyArgs({ mode: 'acp', geminiDir: 'relative/home' }), /absolute/);
});

test('an unknown mode is refused', () => {
  assert.throws(() => buildAgyArgs({ mode: 'remote-control' }), /unknown mode/);
  assert.throws(() => buildAgyArgs({}), /unknown mode/);
});

test('every forbidden flag is refused, bare, with a value, in either case and spelling', () => {
  assert.equal(AGY_FORBIDDEN_FLAGS.length, 7);
  for (const flag of AGY_FORBIDDEN_FLAGS) {
    assert.throws(() => assertAgyArgs(['acp', '--disable-telemetry', flag]), /forbidden flag/, flag);
    assert.throws(() => assertAgyArgs(['acp', '--disable-telemetry', `${flag}=x`]), /forbidden flag/, flag);
    assert.throws(() => assertAgyArgs(['acp', '--disable-telemetry', flag.toUpperCase()]), /forbidden flag/, flag);
    assert.throws(() => assertAgyArgs(['acp', '--disable-telemetry', flag.replace(/-/g, '_').replace(/^__/, '--')]), /forbidden flag/, flag);
  }
});

test('acp without --disable-telemetry, the remote-control and update subcommands are refused', () => {
  assert.throws(() => assertAgyArgs(['acp']), /disable-telemetry/);
  assert.throws(() => assertAgyArgs(['acp', '--login']), /disable-telemetry/);
  assert.throws(() => assertAgyArgs(['remote-control']), /forbidden subcommand/);
  assert.throws(() => assertAgyArgs(['update']), /forbidden subcommand/);
  assert.throws(() => assertAgyArgs([]), /empty/);
  assert.throws(() => assertAgyArgs(['acp', '--disable-telemetry', 3]), /not a string/);
});
