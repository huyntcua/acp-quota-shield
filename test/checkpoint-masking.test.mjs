import test from 'node:test';
import assert from 'node:assert/strict';
import { compactCheckpoint, createCheckpointTracker } from '../src/bridge/checkpoint.mjs';
import { createBridge } from '../src/bridge/router.mjs';

test('checkpoint tracker: waits until budget threshold, then masks older tool outputs while preserving errors and recent turns', () => {
  const tracker = createCheckpointTracker({
    core: 'codex',
    maxChars: 25_000,
    maxUnmaskedTools: 10,
    keep: 3,
  });

  tracker.record({ kind: 'user', text: 'Investigate latency spikes across API services.' });

  // Early failing tool call — MUST remain intact even after checkpoint masking
  tracker.record({
    kind: 'tool',
    name: 'Bash',
    input: { command: 'npm test' },
    result: 'AssertionError: timeout waiting for pool connection at src/db/pool.mjs:88\n' + 'detail '.repeat(200),
    isError: true,
  });

  // First 4 successful large tool calls remain below threshold (no cache-breaking churn)
  for (let i = 1; i <= 4; i++) {
    tracker.record({
      kind: 'tool',
      name: 'Bash',
      input: { command: `rg -n handler_${i} src/` },
      result: `MATCH_${i}_START ` + `src/mod_${i}.mjs:${i}: handler ok\n`.repeat(120) + `MATCH_${i}_END`,
      isError: false,
    });
  }
  assert.equal(tracker.status().shouldCheckpoint, false, 'Must stay cache-stable below budget');

  // Push past maxChars / maxUnmaskedTools threshold
  for (let i = 5; i <= 11; i++) {
    tracker.record({
      kind: 'tool',
      name: i === 6 ? 'Edit' : 'Bash',
      input: i === 6 ? { file_path: 'src/db/pool.mjs' } : { command: `rg -n worker_${i} src/` },
      result: `MATCH_${i}_START ` + `src/worker_${i}.mjs:${i}: ok\n`.repeat(150) + `MATCH_${i}_END`,
      isError: false,
    });
  }
  tracker.record({ kind: 'bot', text: 'Found connection pool leak in src/db/pool.mjs.' });

  const stBefore = tracker.status();
  assert.equal(stBefore.shouldCheckpoint, true);

  const cp = tracker.checkpoint({ format: 'codex' });
  assert.equal(cp.checkpointNumber, 1);
  assert.equal(cp.format, 'codex');
  assert.ok(cp.stats.reductionPct >= 50, `Expected >=50% reduction, got ${cp.stats.reductionPct}%`);
  assert.equal(cp.stats.preservedErrors, 1);

  const serialized = JSON.stringify(cp.payload.items);
  // Early error must be preserved verbatim
  assert.ok(serialized.includes('AssertionError: timeout waiting for pool connection'));
  // Most recent successful tool (i=11) must remain intact
  assert.ok(serialized.includes('MATCH_11_START') && serialized.includes('MATCH_11_END'));
  // Older successful tool output (i=1) must be masked (contains omission marker)
  assert.ok(serialized.includes('characters not shown'));

  // After checkpoint, tracker resets counters so next turns stay cache-stable
  assert.equal(tracker.status().shouldCheckpoint, false);
});

test('compactCheckpoint: emits valid codex, claude, and text formats via bridge facade', () => {
  const bridge = createBridge();
  const entries = [
    { seq: 1, ts: 1700000000000, kind: 'user', text: 'Refactor router.' },
    ...Array.from({ length: 8 }, (_, i) => ({
      seq: i + 2,
      ts: 1700000001000 + i * 1000,
      kind: 'tool',
      name: 'Bash',
      input: { command: `cmd_${i}` },
      result: `OUTPUT_${i}_HEAD ` + 'x'.repeat(2500) + ` OUTPUT_${i}_TAIL`,
      isError: false,
    })),
    { seq: 10, ts: 1700000020000, kind: 'bot', text: 'Done.' },
  ];

  const codexCp = bridge.compactCheckpoint(entries, { core: 'codex', format: 'codex', keep: 2 });
  assert.ok(Array.isArray(codexCp.payload.items) && codexCp.payload.items.length > 0);
  assert.ok(codexCp.stats.savedChars > 8000);

  const claudeCp = compactCheckpoint(entries, { core: 'claude', format: 'claude', keep: 2, sessionId: 's-cp', cwd: '/tmp' });
  assert.ok(Array.isArray(claudeCp.payload.lines) && claudeCp.payload.lines.length > 0);
  assert.doesNotThrow(() => claudeCp.payload.lines.forEach((l) => JSON.parse(l)));

  const textCp = compactCheckpoint(entries, { core: 'antigravity', format: 'text', keep: 2 });
  assert.ok(typeof textCp.payload.text === 'string' && textCp.payload.text.includes('Refactor router.'));
});
