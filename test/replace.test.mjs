import test from 'node:test';
import assert from 'node:assert/strict';
import { replacementPlan } from '../src/search/replace.js';
import { buildLineDiff } from '../src/shared/diff.js';

test('literal dollar signs and capture groups retain their intended meaning', () => {
  const file = { path: 'main.tex', content: 'a1 a2' };
  assert.equal(replacementPlan(file, /a/g, '$&', false).after, '$&1 $&2');
  const plan = replacementPlan(file, /(?<=a)(\d)/g, '[$1]', true);
  assert.equal(plan.after, 'a[1] a[2]');
  assert.equal(plan.count, 2);
  assert.equal(replacementPlan(file, /a/g, 'a', false), null);
});

test('preview distinguishes removed and added lines', () => {
  assert.deepEqual(buildLineDiff('首行\n原稿', '首行\n改稿').map(op => op.type), ['eq', 'del', 'add']);
});
