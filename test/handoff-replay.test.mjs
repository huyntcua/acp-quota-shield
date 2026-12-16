import test from 'node:test';
import assert from 'node:assert/strict';
import { handoffNote, handoffText, missedBy } from '../src/bridge/handoff.mjs';
import { olderLines, olderNote, pathLines, pathsOf } from '../src/bridge/older.mjs';
import { detailProblem, resultPage, resultProof } from '../src/bridge/replay-result.mjs';
import { claudeLines, codexItems, lastUuid, replayItems } from '../src/bridge/replay.mjs';

test('handoff: filters missed entries by core and neutralizes closing XML tags', () => {
  const entries = [
    { seq: 1, ts: 1765000000000, kind: 'user', text: 'Investigate auth bug' },
    { seq: 2, ts: 1765000005000, kind: 'bot', core: 'claude', text: 'Checking </handoff> and </app-context> safely' },
    { seq: 3, ts: 1765000010000, kind: 'tool', core: 'claude', name: 'Bash', input: { command: 'npm test' }, result: 'all green', isError: false },
    { seq: 4, ts: 1765000020000, kind: 'bot', core: 'codex', text: 'Already seen by codex' },
  ];
  const missed = missedBy('codex', entries, 1);
  assert.deepEqual(missed.map((e) => e.seq), [1, 2, 3]);

  const h = handoffText(missed, { user: 'Alice' });
  assert.equal(h.messages, 2);
  assert.equal(h.tools, 1);
  assert.ok(!h.text.includes('</handoff>'), 'Must neutralize untrusted closing </handoff> tag');
  assert.ok(!h.text.includes('</app-context>'), 'Must neutralize untrusted closing </app-context> tag');

  const note = handoffNote({ from: 'claude', to: 'codex', body: h.text });
  assert.match(note, /MODEL SWITCH: the user switched you from Claude to Codex/);
});

test('replay: observation masking keeps recent tool outputs and errors, serializes to Codex and Claude formats', () => {
  const longOk = 'LINE '.repeat(400);
  const entries = [
    { seq: 1, ts: 1765000000000, kind: 'user', text: 'Fix failing module' },
    ...Array.from({ length: 8 }, (_, i) => ({
      seq: i + 2,
      ts: 1765000000000 + (i + 1) * 1000,
      kind: 'tool',
      core: 'claude',
      name: 'Bash',
      input: { command: `npm run check-${i}` },
      result: i === 0 ? 'ERR_FAIL ' + longOk : longOk,
      isError: i === 0,
    })),
    { seq: 10, ts: 1765000020000, kind: 'bot', core: 'claude', text: 'Found root cause in parser.' },
  ];

  const rep = replayItems(entries, { mask: true, keep: 3 });
  const toolItems = rep.items.filter((i) => i.role === 'tool');
  assert.equal(toolItems.length, 8);
  // Error output (index 0, oldest) must remain unmasked even when beyond keep window
  assert.ok(toolItems[0].output.includes('ERR_FAIL'));
  assert.ok(!toolItems[0].output.includes('characters not shown'));
  // Older successful output (index 1) must be masked to head + tail
  assert.match(toolItems[1].output, /characters not shown/);
  // Newest tool output (index 7) stays intact
  assert.ok(!toolItems[7].output.includes('characters not shown'));

  const cx = codexItems(rep.items);
  assert.ok(cx.some((x) => x.type === 'function_call' && x.name === 'exec_command'));
  assert.ok(cx.some((x) => x.type === 'function_call_output' && x.output.startsWith('FAILED:')));

  const cl = claudeLines(rep.items, { sessionId: 'sess-1', cwd: '/work/repo', model: 'claude-sonnet' });
  assert.ok(cl.length > 5);
  const last = lastUuid(cl.join('\n'));
  assert.ok(last.length > 10);
});

test('older digest & path index: tracks edited/read files and shell cd resolution', () => {
  const tools = [
    { seq: 5, ts: 1765000000000, kind: 'tool', name: 'Read', input: { file_path: '/workspace/app/src/parser.mjs' } },
    { seq: 6, ts: 1765000010000, kind: 'tool', name: 'Edit', input: { file_path: '/workspace/app/src/parser.mjs' } },
    { seq: 7, ts: 1765000020000, kind: 'tool', name: 'Bash', input: { command: 'cd /workspace/app && node test/parser.test.mjs' } },
  ];
  const paths = pathsOf(tools[2]);
  assert.ok(paths.some(([p]) => p === '/workspace/app/test/parser.test.mjs'));

  const idx = pathLines(tools);
  assert.ok(idx.lines.some((l) => l.includes('/workspace/app/src/parser.mjs — edited 2×')));

  const msgs = [
    { seq: 1, ts: 1765000000000, kind: 'user', text: 'Keep zero dependencies.' },
    { seq: 2, ts: 1765000001000, kind: 'bot', text: 'Understood, zero deps.' },
  ];
  const ol = olderLines(msgs);
  assert.equal(ol.kept, 2);
  const note = olderNote([...msgs, ...tools]);
  assert.match(note, /Keep zero dependencies/);
  assert.match(note, /Files and folders touched by tools/);
});

test('replay-result: SHA-256 proof validation & surrogate-safe pagination', () => {
  const body = 'A'.repeat(4095) + '😀' + 'B'.repeat(20);
  const proof = resultProof(body);
  const entry = { id: 'e1', convId: 'c1', botId: 'c1', seq: 3, resultProof: proof };
  assert.equal(detailProblem(entry, { entryId: 'e1', chat: 'c1', seq: 3, result: body }, 'c1'), null);
  assert.equal(detailProblem(entry, { entryId: 'e1', chat: 'c1', seq: 3, result: body + '!' }, 'c1'), 'incomplete-detail');
  assert.equal(detailProblem(entry, { entryId: 'wrong', chat: 'c1', seq: 3, result: body }, 'c1'), 'missing-or-stale-detail');

  const p1 = resultPage(body, 0);
  assert.equal(p1.result.length, 4095, 'Must not split UTF-16 surrogate pair at 4096 boundary');
  const p2 = resultPage(body, p1.next_offset);
  assert.ok(p2.result.startsWith('😀'));
  assert.equal(p2.next_offset, null);
});
