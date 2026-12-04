import assert from 'node:assert/strict';
import { test } from 'node:test';

import { analyzeWorkflow } from './check-workflows.mjs';

const PINNED_CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const PINNED_SETUP_NODE = 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce';

function baselineWorkflow(overrides = '') {
  return [
    'name: CI',
    'on:',
    '  push:',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  build:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 10',
    '    steps:',
    '      - uses: ' + PINNED_CHECKOUT,
    '      - uses: ' + PINNED_SETUP_NODE,
    overrides,
    '',
  ].join('\n');
}

test('accepts a workflow with pinned actions, permissions and job timeouts', () => {
  const result = analyzeWorkflow(baselineWorkflow(), 'ci.yml');
  assert.deepEqual(result.problems, []);
  assert.equal(result.usesCount, 2);
  assert.equal(result.jobCount, 1);
});

test('rejects tag-pinned and branch-pinned actions', () => {
  const tag = analyzeWorkflow(baselineWorkflow('      - uses: actions/checkout@v4'), 'ci.yml');
  assert.equal(tag.problems.length, 1);
  assert.match(tag.problems[0], /not pinned to a 40-hex commit SHA/);

  const branch = analyzeWorkflow(baselineWorkflow('      - uses: actions/cache@main'), 'ci.yml');
  assert.equal(branch.problems.length, 1);
  assert.match(branch.problems[0], /not pinned/);
});

test('rejects a workflow without top-level permissions', () => {
  const text = baselineWorkflow().replace('permissions:\n  contents: read\n', '');
  const result = analyzeWorkflow(text, 'ci.yml');
  assert.ok(result.problems.some((problem) => problem.includes('missing top-level "permissions:"')));
});

test('rejects a job without timeout-minutes', () => {
  const text = baselineWorkflow().replace('    timeout-minutes: 10\n', '');
  const result = analyzeWorkflow(text, 'ci.yml');
  assert.ok(result.problems.some((problem) => problem.includes('has no timeout-minutes')));
});

test('allows local composite actions and rejects floating docker references', () => {
  const local = analyzeWorkflow(baselineWorkflow('      - uses: ./.github/actions/pin-check'), 'ci.yml');
  assert.deepEqual(local.problems, []);
  assert.equal(local.usesCount, 3);

  const docker = analyzeWorkflow(baselineWorkflow('      - uses: docker://alpine:3.20'), 'ci.yml');
  assert.equal(docker.problems.length, 1);
  assert.match(docker.problems[0], /docker action must reference a digest/);
});

test('ignores uses: entries that only appear inside comments', () => {
  const result = analyzeWorkflow(
    baselineWorkflow('      # - uses: actions/checkout@v4'),
    'ci.yml',
  );
  assert.deepEqual(result.problems, []);
  assert.equal(result.usesCount, 2);
});
