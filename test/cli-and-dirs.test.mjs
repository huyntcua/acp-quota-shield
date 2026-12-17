import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { bridgeMcpServer } from '../src/bridge/mcp-http.mjs';
import { DiskStall, guarded, isStall, isStalled, resetGates } from '../src/bridge/dirs.mjs';
import { createBridge } from '../src/bridge/router.mjs';

const execFileAsync = promisify(execFile);
const BIN = fileURLToPath(new URL('../bin/acp-quota-shield.mjs', import.meta.url));

function runCli(args, { input = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('CLI: slim, run (preserving non-zero exit), hook, detect, handoff & stats', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-cli-test-'));
  const spillDir = path.join(tmp, 'spill');
  const statsFile = path.join(tmp, 'stats.json');

  try {
    // 1. slim --strong
    const noisy = Array.from({ length: 420 }, (_, i) => `2026-12-16T00:00:00Z INFO cli item ${i}`).join('\n') + '\nERROR: cli_marker\n';
    const rSlim = await runCli(['slim', '--strong', '--spill-dir', spillDir, '--stats-file', statsFile, '--stats'], { input: noisy });
    assert.equal(rSlim.code, 0);
    assert.ok(rSlim.stdout.length < noisy.length / 4);
    assert.match(rSlim.stdout, /cli_marker/);
    assert.match(rSlim.stderr, /\[quota-shield\]/);

    // 2. stats
    const rStats = await runCli(['stats', '--file', statsFile]);
    assert.equal(rStats.code, 0);
    const rep = JSON.parse(rStats.stdout);
    assert.equal(rep.total.hit, 1);

    // 3. run preserves child exit code
    const rRun = await runCli(['run', '--', process.execPath, '-e', 'console.log("hello"); process.exit(3)']);
    assert.equal(rRun.code, 3);
    assert.match(rRun.stdout, /hello/);

    // 4. hook (Claude Code PostToolUse)
    const hookPayload = JSON.stringify({
      tool_name: 'mcp__github__list',
      tool_response: [{ type: 'text', text: JSON.stringify(Array.from({ length: 60 }, (_, i) => ({ id: i, name: `r${i}`, ok: true })), null, 2) }],
      session_id: 'hook-1',
    });
    const rHook = await runCli(['hook'], { input: hookPayload });
    assert.equal(rHook.code, 0);
    const parsedHook = JSON.parse(rHook.stdout);
    assert.equal(parsedHook.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.ok(Array.isArray(parsedHook.hookSpecificOutput.updatedMCPToolOutput));

    const bashOutput = { stdout: noisy, stderr: 'Build failed', interrupted: false, isImage: false };
    const bashHook = await runCli(['hook', '--strong', '--spill-dir', spillDir], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: bashOutput,
        session_id: 'hook-2',
      }),
    });
    assert.equal(bashHook.code, 0);
    const { hookEventName, updatedToolOutput } = JSON.parse(bashHook.stdout).hookSpecificOutput;
    assert.equal(hookEventName, 'PostToolUse');
    assert.ok(updatedToolOutput.stdout.length < noisy.length / 4);
    assert.match(updatedToolOutput.stdout, /cli_marker/);
    assert.deepEqual({ ...updatedToolOutput, stdout: noisy }, bashOutput);

    // 5. detect --json
    const { stdout: detOut } = await execFileAsync(process.execPath, [BIN, 'detect', '--json']);
    const detected = JSON.parse(detOut);
    assert.ok(detected.some((d) => d.id === 'codex'));
    assert.ok(detected.some((d) => d.id === 'copilot'));

    // 6. handoff CLI (text & codex format)
    const transcript = path.join(tmp, 'session.jsonl');
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({ seq: 1, ts: 1765000000000, kind: 'user', text: 'Audit PR #12' }),
        JSON.stringify({ seq: 2, ts: 1765000005000, kind: 'bot', core: 'claude', text: 'Found 1 bug in parser.' }),
      ].join('\n') + '\n',
    );
    const rHand = await runCli(['handoff', '--from', 'claude', '--to', 'codex', '--in', transcript, '--format', 'codex', '--mask']);
    assert.equal(rHand.code, 0);
    const handObj = JSON.parse(rHand.stdout);
    assert.match(handObj.note, /Claude to Codex/);
    assert.ok(Array.isArray(handObj.items) && handObj.items.length >= 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI mcp-bridge: bridges stdio JSON-RPC to loopback HTTP MCP and rejects remote plain HTTP', async () => {
  const srv = await bridgeMcpServer([
    {
      name: 'sum',
      description: 'Add two numbers',
      inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false },
      handler: async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }),
    },
  ]);
  try {
    const req = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sum', arguments: { a: 7, b: 8 } } }) + '\n';
    const r = await runCli(['mcp-bridge', srv.url], { input: req });
    assert.equal(r.code, 0);
    const resp = JSON.parse(r.stdout.trim());
    assert.equal(resp.result.content[0].text, '15');

    const bad = await runCli(['mcp-bridge', 'http://example.com/mcp/secret']);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /Refusing insecure/i);
  } finally {
    srv.close();
  }
});

test('dirs stall guard & createBridge facade', async () => {
  resetGates();
  let release;
  const keepAlive = setTimeout(() => release?.(), 5000);
  try {
    const hung = guarded('/tmp/test-stall-a', () => new Promise((r) => { release = r; }), { ms: 60 });
    await assert.rejects(hung, (e) => e instanceof DiskStall && isStall(e));
    assert.equal(isStalled('/tmp/test-stall-a'), true);
    await assert.rejects(guarded('/tmp/test-stall-b', async () => 'fast', { ms: 60 }), isStall);
    release?.();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(isStalled('/tmp/test-stall-a'), false);
  } finally {
    clearTimeout(keepAlive);
    resetGates();
  }

  const bridge = createBridge();
  const h = bridge.buildHandoff({
    from: 'codex',
    to: 'copilot',
    entries: [{ seq: 1, ts: Date.now(), kind: 'user', text: 'Review changes' }],
  });
  assert.equal(h.format, 'text');
  assert.match(h.text, /Codex to Copilot/);
});
