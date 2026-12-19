import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Slimmer,
  applyTabDelta,
  collapseRuns,
  compactJson,
  dedupeLines,
  expandJson,
  expandRefs,
  expandRuns,
  parseTabs,
} from '../src/shield/slim.mjs';
import { NOTE_MARK } from '../src/shield/crush.mjs';

test('Quota Shield lossless: browser Tab Context delta reconstructs 100% identically across turns', () => {
  const slimmer = new Slimmer();
  const makeTabs = (q3, extra = false) =>
    [
      'Tab Context:',
      '- Executed on tabId: 3',
      '- Available tabs:',
      '  • tabId 1: "Docs" ("https://docs.example.dev/guide")',
      '  • tabId 2: "Issues" ("https://github.com/org/repo/issues")',
      `  • tabId 3: "PR #42" ("https://github.com/org/repo/pull/42${q3}")`,
      ...(extra ? ['  • tabId 4: "Actions" ("https://github.com/org/repo/actions")'] : []),
    ].join('\n');

  const turns = [makeTabs('?tab=files'), makeTabs('?tab=files'), makeTabs('?tab=checks'), makeTabs('?tab=checks', true), makeTabs('?tab=files')];
  let reconstructed = null;
  let savedCount = 0;

  for (const raw of turns) {
    const res = slimmer.apply(
      { tool_name: 'mcp__claude-in-chrome__click', tool_response: [{ type: 'text', text: raw }], session_id: 's1' },
      { botId: 'b1', strong: false },
    );
    const out = res ? res.output[0].text : raw;
    if (res) savedCount += res.saved;
    reconstructed = reconstructed ? applyTabDelta(reconstructed, out) : parseTabs(out);
    assert.deepEqual(reconstructed, parseTabs(raw));
  }
  assert.ok(savedCount > 500, `Expected significant tab delta savings, got ${savedCount}`);

  // Reset forces a full tab listing again
  slimmer.reset('s1');
  const afterReset = slimmer.apply(
    { tool_name: 'mcp__claude-in-chrome__click', tool_response: [{ type: 'text', text: turns[0] }], session_id: 's1' },
    { botId: 'b1', strong: false },
  );
  assert.equal(afterReset, null, 'First block after session reset must be kept full');
});

test('Quota Shield lossless: uniform JSON array table encoding roundtrips exactly', () => {
  const data = Array.from({ length: 40 }, (_, i) => ({
    id: i + 1,
    name: `item-${i}`,
    active: i % 2 === 0,
    tags: i % 3 === 0 ? ['a', 'b'] : null,
    meta: { count: i * 10 },
  }));
  const raw = JSON.stringify(data, null, 2);
  const compact = compactJson(raw);
  assert.ok(compact && compact.length < raw.length * 0.5);
  assert.deepEqual(expandJson(compact), data);
});

test('Quota Shield lossless: consecutive runs and long-line back-references roundtrip cleanly', () => {
  const repeated = 'INFO [worker] heartbeat healthy status=200\n'.repeat(25) + 'WARN retry triggered\n';
  const collapsed = collapseRuns(repeated);
  assert.ok(collapsed.length < repeated.length / 4);
  assert.equal(expandRuns(collapsed), repeated);

  const longLine = '2026-12-16T00:00:00Z INFO compiling package @scope/very-long-package-name-for-deduplication-check-with-flags --target=es2024 --strict --emit-declarations --sourcemap --out-dir=dist/esm';
  const body = Array.from({ length: 8 }, (_, i) => `${longLine}\nstep ${i + 1} finished cleanly in 12ms`).join('\n');
  const deduped = dedupeLines(body);
  assert.ok(deduped.length < body.length);
  assert.equal(expandRefs(deduped), body);
});

test('Quota Shield lossless: repeated <system-reminder> blocks are deduplicated per session', () => {
  const slimmer = new Slimmer();
  const reminder = `<system-reminder>\n${'Always follow repository security guidelines and verify tests before committing. '.repeat(4)}\n</system-reminder>`;
  const first = slimmer.apply(
    { tool_name: 'mcp__docs__fetch', tool_response: [{ type: 'text', text: reminder }], session_id: 'rem1' },
    { botId: 'b1' },
  );
  assert.equal(first, null, 'First occurrence of a reminder must stay intact');

  const second = slimmer.apply(
    { tool_name: 'mcp__docs__fetch', tool_response: [{ type: 'text', text: reminder }], session_id: 'rem1' },
    { botId: 'b1' },
  );
  assert.ok(second && second.saved > 150);
  assert.match(second.output[0].text, /same reminder as before/i);
});

test('Quota Shield safety: never touches Read/Edit/Write or viewer shell commands', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-viewer-'));
  try {
    const slimmer = new Slimmer({ dir });
    const bigFile = Array.from({ length: 400 }, (_, i) => `export const value_${i} = ${i}; // repeated comment line for testing`).join('\n');

    assert.equal(slimmer.apply({ tool_name: 'Read', tool_response: bigFile }, { botId: 'b1', strong: true }), null);
    assert.equal(slimmer.apply({ tool_name: 'Edit', tool_response: bigFile }, { botId: 'b1', strong: true }), null);

    // `cat file.js` is a viewer command -> strong crush must not hide source code lines
    const catOut = slimmer.apply(
      { tool_name: 'Bash', tool_input: { command: 'cat src/app.mjs' }, tool_response: bigFile },
      { botId: 'b1', strong: true },
    );
    assert.equal(catOut, null, 'Viewer shell commands must remain exact');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Quota Shield strong: spills lossless copy with mode 0600, persists stats, and prunes cleanly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-spill-'));
  const spillDir = path.join(root, 'spill');
  const statsFile = path.join(root, 'stats.json');
  try {
    const slimmer = new Slimmer({ dir: spillDir, file: statsFile });
    const noisy = Array.from({ length: 600 }, (_, i) => `2026-12-16T01:00:${String(i % 60).padStart(2, '0')}Z INFO build step ${i} ok`).join('\n') + '\nERROR: link failed on target x\n';
    const res = slimmer.apply(
      { tool_name: 'Bash', tool_input: { command: 'npm run build' }, tool_response: { stdout: noisy, stderr: '' }, session_id: 's2' },
      { botId: 'bot-alpha', strong: true },
    );
    assert.ok(res, 'Noisy build log should compress strongly');
    assert.ok(res.output.stdout.includes(NOTE_MARK));
    assert.ok(res.output.stdout.includes('ERROR: link failed on target x'));
    const m = res.output.stdout.match(/(\/[^\s\]]+\.txt)/);
    assert.ok(m, 'Header must reference the spill file path');
    const st = fs.statSync(m[1]);
    if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600, 'Spill file must use restrictive 0600 permissions');
    assert.equal(fs.readFileSync(m[1], 'utf8'), noisy);

    slimmer.flush();
    assert.ok(fs.existsSync(statsFile));
    const reloaded = new Slimmer({ file: statsFile });
    const report = reloaded.report('all');
    assert.equal(report.total.n, 1);
    assert.equal(report.total.hit, 1);
    assert.ok(report.total.saved > 10_000);
    assert.ok(report.total.tokens > 5_000);

    slimmer.dropBot('bot-alpha');
    assert.equal(fs.existsSync(m[1]), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Quota Shield strong: compresses medium context-heavy git diff and single-file grep with exact spill', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-diff-grep-'));
  try {
    const slimmer = new Slimmer({ dir: root });
    const diff = Array.from({ length: 4 }, (_, i) => [
      `diff --git a/src/mod_${i}.mjs b/src/mod_${i}.mjs`,
      `index 1234567..89abcde 100644`,
      `--- a/src/mod_${i}.mjs`,
      `+++ b/src/mod_${i}.mjs`,
      `@@ -20,11 +20,11 @@ export function run_${i}() {`,
      `   // Support queue: routing-${i}`,
      ...Array.from({ length: 4 }, (_, k) => `   const ctxBefore_${i}_${k} = readRuntimeOption('flag_${k}', state);`),
      `-  const mode = 'legacy_${i}';`,
      `+  const mode = 'strict_${i}';`,
      ...Array.from({ length: 4 }, (_, k) => `   const ctxAfter_${i}_${k} = emitAuditEvent('step_${k}', state);`),
    ].join('\n')).join('\n');

    const resDiff = slimmer.apply(
      { tool_name: 'Bash', tool_input: { command: "sed -i '' 's/legacy/strict/g' src/mod_*.mjs && git diff" }, tool_response: diff },
      { botId: 'b-diff', strong: true },
    );
    assert.ok(resDiff && resDiff.saved > 1000, 'Context-heavy medium diff after sed -i should compress');
    const files = resDiff.output.split('\ndiff --git ').slice(1);
    assert.equal(files.length, 4);
    for (const [i, file] of files.entries()) {
      assert.ok(file.startsWith(`a/src/mod_${i}.mjs b/src/mod_${i}.mjs`));
      assert.ok(file.includes(`   // Support queue: routing-${i}`));
      assert.ok(file.includes(`-  const mode = 'legacy_${i}';`));
      assert.ok(file.includes(`+  const mode = 'strict_${i}';`));
    }
    const spill = resDiff.output.match(/Full output \([^)]*\): ([^\]\n]+\.txt)/);
    assert.ok(spill);
    assert.equal(fs.readFileSync(spill[1], 'utf8'), diff);

    const singleGrep = Array.from({ length: 70 }, (_, i) => `${(i + 1) * 15}:  const result_${i} = computeWidget(payload_${i}, config);`).join('\n');
    const resGrep = slimmer.apply(
      { tool_name: 'Bash', tool_input: { command: 'rg -n computeWidget src/widgets.mjs' }, tool_response: singleGrep },
      { botId: 'b-diff', strong: true },
    );
    assert.ok(resGrep && resGrep.saved > 2500, 'Single-file grep output should compress strongly');
    assert.ok(resGrep.output.includes('Single-file search (70 matches'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
