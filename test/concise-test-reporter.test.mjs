import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const reporter = fileURLToPath(new URL('../benchmarks/concise-test-reporter.mjs', import.meta.url));

test('concise reporter bounds failure details while keeping full TAP and the exit code', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-shield-reporter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'fixture.mjs');
  const tap = join(dir, 'tests.tap');
  writeFileSync(fixture, [
    "import test from 'node:test';",
    "test('pending case', { todo: true }, () => { throw Error('pending error'); });",
    "test('parent test', async (t) => {",
    "  for (let n = 1; n <= 4; n++) {",
    "    await t.test('case ' + n, () => { throw Error('error ' + n + '\\nextra detail'); });",
    "  }",
    "});",
  ].join('\n'));

  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const { status, stdout, stderr } = spawnSync(process.execPath, [
    '--test', '--test-reporter=' + reporter, '--test-reporter-destination=stdout',
    '--test-reporter=tap', '--test-reporter-destination=' + tap, fixture,
  ], { encoding: 'utf8', env });

  assert.equal(status, 1, stderr);
  assert.deepEqual(stdout.match(/^Failure: .+$/gm), [
    'Failure: case 1 | error 1',
    'Failure: case 2 | error 2',
    'Failure: case 3 | error 3',
  ]);
  assert.match(stdout, /^Status: FAIL\..+todo: 1\.$/m);
  assert.match(stdout, /^Additional failures: 1\.$/m);
  assert.doesNotMatch(stdout, /extra detail/);
  const fullReport = readFileSync(tap, 'utf8');
  assert.match(fullReport, /not ok 4 - case 4/);
  assert.match(fullReport, /extra detail/);
});
