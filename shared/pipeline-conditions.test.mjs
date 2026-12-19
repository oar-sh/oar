import test from 'node:test';
import assert from 'node:assert/strict';

import { CONDITION_LIMITS, conditionProblem, evaluateCondition, parseCondition, pickBranchRoute } from './pipeline-conditions.mjs';

const inputs = {
  status: 'done',
  score: 0.8,
  count: 3,
  flag: false,
  empty: null,
  tags: ['red', 'blue', 2],
  title: 'Mesh for character c-17',
  facts: { size: { w: 2 }, list: [{ id: 'a' }] },
};

const holds = (text) => {
  const parsed = parseCondition(text);
  assert.equal(parsed.ok, true, `${text}: ${parsed.error}`);
  return evaluateCondition(parsed.condition, inputs);
};

test('equality is JSON equality; a bare word is a string; types are not converted', () => {
  assert.equal(holds('status == done'), true);
  assert.equal(holds('status == "done"'), true);
  assert.equal(holds('status != done'), false);
  assert.equal(holds('count == 3'), true);
  assert.equal(holds('count == "3"'), false);
  assert.equal(holds('flag == false'), true);
  assert.equal(holds('empty == null'), true);
  assert.equal(holds('missing == null'), false);
  assert.equal(holds('facts.size.w == 2'), true);
  assert.equal(holds('facts.list.0.id == a'), true);
  assert.equal(holds('count==3'), true);
});

test('number comparisons match numbers only', () => {
  assert.equal(holds('score >= 0.8'), true);
  assert.equal(holds('score > 0.8'), false);
  assert.equal(holds('count < 4'), true);
  assert.equal(holds('count <= -1'), false);
  assert.equal(holds('status > 1'), false);
  assert.equal(holds('missing < 1'), false);
  assert.equal(conditionProblem('count > three'), '> compares numbers; the literal is not one');
});

test('contains: a substring of a text or an element of a list', () => {
  assert.equal(holds('title contains c-17'), true);
  assert.equal(holds('title contains "for character"'), true);
  assert.equal(holds('tags contains blue'), true);
  assert.equal(holds('tags contains 2'), true);
  assert.equal(holds('tags contains "2"'), false);
  assert.equal(holds('count contains 3'), false);
});

test('matches: flags, the input cut, and refused patterns', () => {
  assert.equal(holds('title matches /^mesh/i'), true);
  assert.equal(holds('title matches /^mesh/'), false);
  assert.equal(holds('count matches /3/'), false);
  const long = parseCondition('text matches /x$/');
  assert.equal(evaluateCondition(long.condition, { text: `${'a'.repeat(CONDITION_LIMITS.inputMax)}x` }), false);
  assert.equal(evaluateCondition(long.condition, { text: `${'a'.repeat(CONDITION_LIMITS.inputMax - 1)}x` }), true);
  for (const [text, error] of [
    ['title matches (a+)+', 'matches takes /pattern/flags'],
    ['title matches /(a+)+$/', 'a quantified group may not hold a quantifier'],
    ['title matches /(\\w*)*$/', 'a quantified group may not hold a quantifier'],
    ['title matches /((a)+)+/', 'a quantified group may not hold a quantifier'],
    ['title matches /(x{2,}){3}/', 'a quantified group may not hold a quantifier'],
    ['title matches /(a)\\1/', 'backreferences are not allowed'],
    ['title matches /(?<n>a)\\k<n>/', 'backreferences are not allowed'],
    ['title matches /a/g', 'the flags may only be i, m, s and u'],
    ['title matches /[/', 'the pattern is not a valid regular expression'],
    ['title matches //', 'the pattern is empty'],
    [`title matches /${'a'.repeat(CONDITION_LIMITS.patternMax + 1)}/`, `the pattern is longer than ${CONDITION_LIMITS.patternMax} characters`],
  ]) assert.equal(conditionProblem(text), error, text);
  assert.equal(CONDITION_LIMITS.inputMax, 4000);
  for (const text of ['title matches /(a)+b/', 'title matches /(?:ab)+/', 'title matches /[(+]+x/', 'title matches /(a+)?b/']) {
    assert.equal(conditionProblem(text), null, text);
  }
});

test('exists: not missing and not null', () => {
  assert.equal(holds('flag exists'), true);
  assert.equal(holds('empty exists'), false);
  assert.equal(holds('missing exists'), false);
  assert.equal(holds('facts.size exists'), true);
});

test('malformed conditions are refused with a reason; nothing is evaluated as code', () => {
  for (const text of ['', '   ', null, 'status', 'status =~ x', 'status == done now', 'status == [1]', 'status == {"a":1}', 'status == "open', '== x', 'a..b == 1', 'status exists 1', 'x'.repeat(CONDITION_LIMITS.textMax + 1)]) {
    assert.equal(typeof conditionProblem(text), 'string', String(text).slice(0, 40));
  }
  assert.equal(holds('constructor exists'), false);
  assert.equal(holds('__proto__ exists'), false);
  assert.equal(holds('title.constructor exists'), false);
});

test('pickBranchRoute: the first rule that holds, then else, then none', () => {
  const rules = [{ if: 'score > 0.9', then: 'publish' }, { if: 'status == done', then: 'review' }, { if: 'count == 3', then: 'never' }];
  assert.deepEqual(pickBranchRoute(rules, 'retry', inputs), { route: 'review', rule: 1 });
  assert.deepEqual(pickBranchRoute([{ if: 'score > 0.9', then: 'publish' }], 'retry', inputs), { route: 'retry', rule: 'else' });
  assert.deepEqual(pickBranchRoute([{ if: 'score > 0.9', then: 'publish' }], undefined, inputs), { route: null, rule: null });
  assert.deepEqual(pickBranchRoute([{ if: 'score >', then: 'x' }], 'retry', inputs).route, null);
  assert.match(pickBranchRoute([{ if: 'score >', then: 'x' }], 'retry', inputs).error, /^when 1: /);
});

test('pickBranchRoute: a matcher that throws fails the branch with the rule number and its message', () => {
  const rules = [{ if: 'status == open', then: 'never' }, { if: 'title matches /^mesh/i', then: 'x' }];
  const seen = [];
  const match = (regex, input) => { seen.push([regex.source, regex.flags, input]); throw new Error('the pattern did not finish'); };
  assert.deepEqual(pickBranchRoute(rules, 'retry', inputs, { match }), { route: null, rule: null, error: 'when 2: the pattern did not finish' });
  assert.deepEqual(seen, [['^mesh', 'i', inputs.title]]);
  assert.deepEqual(pickBranchRoute(rules, 'retry', inputs, { match: () => true }), { route: 'x', rule: 1 });
});
