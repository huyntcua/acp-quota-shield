import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { grepSpill, listSpillFiles, readSpillSlice } from '../src/shield/recall.mjs';
import { createShieldMcpHandler } from '../src/shield/mcp-server.mjs';

const BIN = fileURLToPath(new URL('../bin/acp-quota-shield.mjs', import.meta.url));

test('recall: reads exact line slices, greps matches, and blocks path traversal / symlink escapes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-recall-'));
  const spillDir = path.join(root, 'spill');
  const botDir = path.join(spillDir, 'sess1');
  fs.mkdirSync(botDir, { recursive: true });
  const target = path.join(botDir, '0123456789.txt');
  const outside = path.join(root, 'secret.txt');
  fs.writeFileSync(outside, 'TOP_SECRET_VALUE\n');
  fs.writeFileSync(target, Array.from({ length: 120 }, (_, i) => `line-${i + 1} ${i === 76 ? 'CRITICAL_MARKER' : 'normal'}`).join('\n'));

  try {
    const slice = readSpillSlice(spillDir, target, { startLine: 75, endLine: 79 });
    assert.equal(slice.startLine, 75);
    assert.equal(slice.endLine, 79);
    assert.equal(slice.totalLines, 120);
    assert.match(slice.text, /77: line-77 CRITICAL_MARKER/);

    const hit = grepSpill(spillDir, target, 'critical_marker', { context: 1 });
    assert.equal(hit.matches, 1);
    assert.match(hit.text, /76- line-76 normal/);
    assert.match(hit.text, /77: line-77 CRITICAL_MARKER/);
    assert.match(hit.text, /78- line-78 normal/);

    assert.equal(listSpillFiles(spillDir).length, 1);

    // Block direct outside path and relative traversal
    assert.throws(() => readSpillSlice(spillDir, outside), /outside the Quota Shield spill directory/i);
    assert.throws(() => readSpillSlice(spillDir, path.join(spillDir, '..', 'secret.txt')), /outside the Quota Shield spill directory/i);

    // Block symlink pointing outside spillDir
    if (process.platform !== 'win32') {
      const link = path.join(botDir, 'abcdef0123.txt');
      fs.symlinkSync(outside, link);
      assert.throws(() => readSpillSlice(spillDir, link), /outside the Quota Shield spill directory/i);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP stdio server: initialize, tools/list, shield_compress, shield_read, shield_exec, shield_stats E2E', async () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-mcp-e2e-'));
  const child = spawn(process.execPath, [BIN, 'mcp', '--strong', '--spill-dir', spillDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const m = JSON.parse(line);
    const p = pending.get(m.id);
    if (p) {
      pending.delete(m.id);
      p(m);
    }
  });
  let seq = 0;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.serverInfo.name, 'acp-quota-shield');

    const listed = await rpc('tools/list', {});
    const names = listed.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['shield_exec', 'shield_compress', 'shield_read', 'shield_stats']);

    const bigLog = Array.from({ length: 450 }, (_, i) => `2026-12-16T00:00:00Z INFO row ${i} ok`).join('\n') + '\nERROR: needle_found_here\n';
    const comp = await rpc('tools/call', { name: 'shield_compress', arguments: { text: bigLog, tool: 'Bash', command: 'npm test', strong: true } });
    assert.equal(comp.result.isError, false);
    const compressedText = comp.result.content[0].text;
    assert.ok(compressedText.length < bigLog.length / 4);
    assert.match(compressedText, /needle_found_here/);
    const fileMatch = compressedText.match(/(\/[^\s\]]+\.txt)/);
    assert.ok(fileMatch, 'Compressed output must include spill file path');

    const readRes = await rpc('tools/call', { name: 'shield_read', arguments: { file: fileMatch[1], query: 'needle_found_here' } });
    assert.equal(readRes.result.isError, false);
    assert.match(readRes.result.content[0].text, /451: ERROR: needle_found_here/);

    const execRes = await rpc('tools/call', { name: 'shield_exec', arguments: { command: 'node -e "console.log(42)"' } });
    assert.equal(execRes.result.isError, false);
    assert.match(execRes.result.content[0].text, /42/);

    const statsRes = await rpc('tools/call', { name: 'shield_stats', arguments: {} });
    const stats = JSON.parse(statsRes.result.content[0].text);
    assert.ok(stats.saved > 10_000);
    assert.equal(stats.tokensSaved, Math.round(stats.saved * 0.51));
    assert.equal(stats.tokensBefore - stats.tokensAfter, stats.tokensSaved);
  } finally {
    rl.close();
    child.stdin.end();
    await new Promise((r) => child.once('close', r));
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test('MCP handler respects allowExec: false', async () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-mcp-noexec-'));
  try {
    const h = createShieldMcpHandler({ spillDir, allowExec: false });
    const list = await h.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.ok(!list.result.tools.some((t) => t.name === 'shield_exec'));
    const blocked = await h.callTool('shield_exec', { command: 'echo hi' });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /disabled/i);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});
