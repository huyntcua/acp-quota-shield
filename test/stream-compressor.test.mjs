import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { compressStream, StreamCompressor, STREAM_THRESHOLD } from '../src/shield/stream.mjs';
import { grepSpill, readSpillSlice } from '../src/shield/recall.mjs';
import { NOTE_MARK } from '../src/shield/crush.mjs';

const CLI = fileURLToPath(new URL('../bin/acp-quota-shield.mjs', import.meta.url));

test('StreamCompressor: streams >5 MiB log with bounded memory, preserves buried error + stack, spills 0600, and supports recall', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-stream-5mb-'));
  try {
    // Generate > 5 MiB of repetitive CI build logs (exceeding default 4 MB CRUSH_MAX)
    const line = '2026-12-17T02:00:00Z INFO [worker-3] compiled artifact target/module-core-service-v2 ok in 14ms\n';
    const chunkBlock = line.repeat(600); // ~57 KB per chunk
    const totalChunks = 95; // ~5.4 MiB total
    let expectedBytes = 0;

    async function* gen() {
      const head = '=== BUILD START v1.1.0 ===\n';
      expectedBytes += Buffer.byteLength(head);
      yield head;
      for (let i = 0; i < totalChunks; i++) {
        if (i === 48) {
          const errBlock =
            '2026-12-17T02:05:11Z ERROR NullPointerException: missing tenant key in Router\n' +
            '    at com.example.router.Dispatch.route(Dispatch.java:214)\n' +
            '    at com.example.router.Server.handle(Server.java:88)\n';
          expectedBytes += Buffer.byteLength(errBlock);
          yield errBlock;
        }
        expectedBytes += Buffer.byteLength(chunkBlock);
        yield chunkBlock;
      }
      const tail = '=== BUILD FAILED (exit code 1) ===\n';
      expectedBytes += Buffer.byteLength(tail);
      yield tail;
    }

    assert.ok(STREAM_THRESHOLD === 4_000_000);
    const res = await compressStream(Readable.from(gen()), {
      spillDir: root,
      botId: 'bot-stream',
      command: 'mvn clean verify',
    });

    assert.equal(res.streamed, true);
    assert.ok(res.totalBytes > 5 * 1024 * 1024, `Expected >5 MiB streamed, got ${res.totalBytes}`);
    assert.equal(res.totalBytes, expectedBytes);
    assert.ok(res.text.length < 8000, `Expected compact summary <8 KB, got ${res.text.length}`);
    assert.ok(res.text.includes(NOTE_MARK));
    assert.ok(res.text.includes('BUILD START v1.1.0'));
    assert.ok(res.text.includes('NullPointerException: missing tenant key in Router'));
    assert.ok(res.text.includes('Dispatch.java:214'));
    assert.ok(res.text.includes('BUILD FAILED (exit code 1)'));
    assert.ok(res.errors >= 1);

    // Spill file permissions and exact byte-for-byte fidelity
    const st = fs.statSync(res.spillFile);
    assert.equal(st.size, expectedBytes);
    if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600);

    // Recall via readSpillSlice & grepSpill
    const headSlice = readSpillSlice(root, res.spillFile, { startLine: 1, endLine: 2 });
    assert.ok(headSlice.text.includes('BUILD START v1.1.0'));
    const hit = grepSpill(root, res.spillFile, 'NullPointerException');
    assert.equal(hit.matches, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('StreamCompressor: stays in-memory below threshold and never streams viewer commands', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-stream-guard-'));
  try {
    // Below threshold -> streamed: false
    const scSmall = new StreamCompressor({ spillDir: root, command: 'npm test', threshold: 4096 });
    scSmall.push('short output\n');
    const finSmall = scSmall.finish();
    assert.equal(finSmall.streamed, false);
    assert.equal(finSmall.text, 'short output\n');

    // Viewer command above threshold -> stays unstreamed (never lossily compresses `cat`)
    const scViewer = new StreamCompressor({ spillDir: root, command: 'cat large.sql', threshold: 1024 });
    scViewer.push('SELECT 1;\n'.repeat(500));
    const finViewer = scViewer.finish();
    assert.equal(finViewer.streamed, false);
    assert.equal(finViewer.text.length, 5000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI slim & run: activate streaming compressor above --stream-threshold and preserve exit code', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-stream-cli-'));
  const spillDir = path.join(root, 'spill');
  const statsFile = path.join(root, 'stats.json');
  try {
    const bigInput =
      'START\n' +
      '2026-12-17T00:00:00Z INFO ok processing batch item 12345\n'.repeat(400) +
      '2026-12-17T00:01:00Z ERROR FatalBuildError: target failed\n' +
      'END\n';
    const slimOut = execFileSync(
      process.execPath,
      [CLI, 'slim', '--strong', '--stream-threshold', '4096', '--spill-dir', spillDir, '--stats-file', statsFile],
      { input: bigInput, encoding: 'utf8' },
    );
    assert.ok(slimOut.includes(NOTE_MARK));
    assert.ok(slimOut.includes('streamed'));
    assert.ok(slimOut.includes('FatalBuildError: target failed'));
    assert.ok(slimOut.length < bigInput.length * 0.25);

    const runInput = Array.from({ length: 400 }, (_, i) => `2026-12-17T00:00:00Z INFO step ${i} passed\n`).join('') + 'ERROR: build aborted\n';
    const warning = 'Build aborted. See output for details.\n';
    const runCmd = `node -e "for (let i = 0; i < 400; i++) console.log('2026-12-17T00:00:00Z INFO step ' + i + ' passed'); console.log('ERROR: build aborted'); console.error('${warning.trimEnd()}'); process.exitCode = 2;"`;
    let code = 0;
    let runOut = '';
    try {
      runOut = execFileSync(
        process.execPath,
        [CLI, 'run', '--strong', '--stream-threshold', '4096', '--spill-dir', spillDir, '--stats-file', statsFile, '--bot-id', 'stream-test', '--shell-b64', Buffer.from(runCmd).toString('base64')],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      code = err.status;
      runOut = String(err.stdout || '');
      assert.equal(err.stderr, warning);
    }
    assert.equal(code, 2);
    assert.ok(runOut.includes('streamed'));
    assert.ok(runOut.includes('ERROR: build aborted'));
    const report = JSON.parse(execFileSync(process.execPath, [CLI, 'stats', '--file', statsFile], { encoding: 'utf8' }));
    const stats = report.byBot['stream-test'];
    assert.equal(stats.n, 1);
    assert.equal(stats.before, runInput.length + warning.length);
    assert.equal(stats.saved, runInput.length - runOut.length);
    assert.equal(stats.tokensSaved, Math.round(stats.saved * 0.51));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
