// Reproducible Quota Shield benchmark suite across realistic developer tool outputs.
// Measures exact character reduction, estimated token savings, lossless roundtrip
// fidelity, strong spill-to-disk recall integrity, and latency (ms).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  Slimmer,
  applyTabDelta,
  compactJson,
  expandJson,
  collapseRuns,
  expandRuns,
  parseTabs,
  TOKENS_PER_CHAR,
} from '../src/shield/slim.mjs';
import { grepSpill, readSpillSlice } from '../src/shield/recall.mjs';

const CHECK = process.argv.includes('--check');

function buildFixtures() {
  // 1. Repetitive CI test & build log (1,200 lines with a real error buried in the middle)
  const logLines = ['> project@1.0.0 test', '> node --test "test/*.test.mjs"'];
  for (let i = 1; i <= 1150; i++) {
    logLines.push(`2026-12-16T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.120Z INFO  [worker-${(i % 4) + 1}] ok test-case-${i} duration=${12 + (i % 7)}ms`);
    if (i === 612) {
      logLines.push('2026-12-16T10:10:12.400Z ERROR [worker-2] AssertionError: expected status 200, got 503 at src/bridge/codex.mjs:441');
      logLines.push('    at Object.runTurn (src/bridge/codex.mjs:441:15)');
    }
  }
  logLines.push('ℹ tests 1150', 'ℹ pass 1149', 'ℹ fail 1');
  const ciLog = logLines.join('\n');

  // 2. Uniform JSON API response (250 repository/PR records)
  const prs = Array.from({ length: 250 }, (_, i) => ({
    number: 1000 + i,
    state: i === 187 ? 'failed_checks' : 'open',
    author: `contributor_${i % 12}`,
    branch: `feat/module-${i % 25}`,
    additions: (i * 17) % 420,
    deletions: (i * 7) % 110,
    review_state: i % 5 === 0 ? 'CHANGES_REQUESTED' : 'APPROVED',
    updated_at: `2026-12-16T09:${String(i % 60).padStart(2, '0')}:00Z`,
  }));
  const jsonPayload = JSON.stringify(prs, null, 2);

  // 3. Large CSV metrics table (300 rows + 1 anomaly)
  const csvRows = ['bucket_id,service,region,p50_ms,p99_ms,error_rate,status'];
  for (let i = 0; i < 300; i++) {
    const anomaly = i === 214;
    csvRows.push(
      `b-${String(i + 1).padStart(4, '0')},api-gateway,us-east-1,${anomaly ? 840 : 18 + (i % 5)},${anomaly ? 4920 : 42 + (i % 9)},${anomaly ? '0.420' : '0.001'},${anomaly ? 'ERROR' : 'OK'}`,
    );
  }
  const csvPayload = csvRows.join('\n');

  // 4. Documentation HTML page (~42 KB with nav boilerplate + real technical sections)
  const sections = Array.from({ length: 18 }, (_, i) => {
    const body = `Section ${i + 1} explains ACP JSON-RPC framing, session resume guarantees, and permission policy enforcement. `.repeat(16);
    return `<section id="sec-${i + 1}"><h2>${i + 1}. Protocol Detail ${i + 1}</h2><p>${body}</p><pre><code>session/prompt -> session/update (chunk ${i + 1})</code></pre></section>`;
  }).join('\n');
  const htmlPayload = `<!doctype html><html><head><title>ACP Spec</title><style>body{font-family:sans-serif;margin:0}nav{display:flex}</style><script>window.__DATA__=${JSON.stringify({ nav: Array.from({ length: 40 }, (_, i) => `/docs/page-${i}`) })};</script></head><body><nav><a href="/">Home</a><a href="/docs">Docs</a><a href="/api">API</a></nav><main><h1>Agent Client Protocol Reference</h1>${sections}</main><footer>Copyright 2026</footer></body></html>`;

  // 5. Grep results across many files (350 matches)
  const grepLines = [];
  for (let i = 0; i < 350; i++) {
    const file = `src/modules/mod_${String(i % 14).padStart(2, '0')}.mjs`;
    grepLines.push(`${file}:${10 + i * 2}:  const token = normalizeToken(payload, opts); // match ${i}`);
  }
  const grepPayload = grepLines.join('\n');

  // 6. Single-file grep output (120 matches in one large module)
  const singleGrepLines = [];
  for (let i = 1; i <= 120; i++) {
    const ln = i * 18;
    if (i === 77) singleGrepLines.push(`${ln}:  throw new Error('Unhandled protocol frame timeout in router');`);
    else singleGrepLines.push(`${ln}:  const token_${i} = normalizeToken(payload, opts); // callsite ${i}`);
  }
  const singleGrepPayload = singleGrepLines.join('\n');

  // 7. Medium unified git diff (6 files with surrounding unchanged context)
  const diffPayload = Array.from({ length: 6 }, (_, i) => [
    `diff --git a/src/handlers/handler_${i}.mjs b/src/handlers/handler_${i}.mjs`,
    `index 1111111..2222222 100644`,
    `--- a/src/handlers/handler_${i}.mjs`,
    `+++ b/src/handlers/handler_${i}.mjs`,
    `@@ -30,12 +30,12 @@ export function processRequest_${i}(req, ctx) {`,
    ...Array.from({ length: 5 }, (_, k) => `   const before_${i}_${k} = loadContextField(ctx, 'field_${k}', defaults);`),
    `-  return legacyDispatch_${i}(req, ctx);`,
    `+  return shieldedDispatch_${i}(req, ctx);`,
    ...Array.from({ length: 5 }, (_, k) => `   const after_${i}_${k} = recordTelemetryMetric(ctx, 'metric_${k}', req.id);`),
  ].join('\n')).join('\n');

  // 8. Browser MCP Tab Context sequence (12 consecutive turns)
  const tabBlocks = [];
  for (let turn = 0; turn < 12; turn++) {
    const tabs = [];
    for (let id = 1; id <= 10; id++) {
      const q = id === 3 ? `?page=${turn + 1}` : id === 7 ? `?ts=${170000 + turn}` : '';
      tabs.push(`  • tabId ${id}: "Workspace Tab ${id}" ("https://app.example.dev/repo/pull/${100 + id}${q}")`);
    }
    tabBlocks.push(`Tab Context:\n- Executed on tabId: 3\n- Available tabs:\n${tabs.join('\n')}`);
  }

  return { ciLog, jsonPayload, csvPayload, htmlPayload, grepPayload, singleGrepPayload, diffPayload, tabBlocks };
}

const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-shield-bench-'));
try {
  const fx = buildFixtures();
  const losslessSlimmer = new Slimmer();
  const strongSlimmer = new Slimmer({ dir: spillDir });

  // Verify lossless roundtrip invariants first
  const compact = compactJson(fx.jsonPayload);
  assert.ok(compact, 'JSON payload should compact');
  assert.deepEqual(expandJson(compact), JSON.parse(fx.jsonPayload), 'JSON table expansion must be 100% lossless');

  const repeatedLog = 'INFO heartbeat ok\n'.repeat(40) + 'ERROR failed\n';
  assert.equal(expandRuns(collapseRuns(repeatedLog)), repeatedLog, 'Run collapsing must be 100% lossless');

  const rows = [];

  const cases = [
    { name: 'CI test log (1,150 lines + error)', tool: 'Bash', command: 'npm test', text: fx.ciLog, mustContain: 'AssertionError' },
    { name: 'JSON API array (250 PR objects)', tool: 'mcp__github__list_prs', command: '', text: fx.jsonPayload, mustContain: 'failed_checks' },
    { name: 'CSV metrics (300 rows + anomaly)', tool: 'Bash', command: 'curl -s metrics.csv', text: fx.csvPayload, mustContain: 'ERROR' },
    { name: 'HTML docs page (~42 KB)', tool: 'mcp__fetch__get', command: '', text: fx.htmlPayload, mustContain: 'Agent Client Protocol Reference' },
    { name: 'Grep output (350 hits / 14 files)', tool: 'Bash', command: 'rg normalizeToken src', text: fx.grepPayload, mustContain: 'mod_00.mjs' },
    { name: 'Single-file grep (120 hits)', tool: 'Bash', command: 'rg -n normalizeToken src/router.mjs', text: fx.singleGrepPayload, mustContain: 'Unhandled protocol frame timeout' },
    { name: 'Unified git diff (6 files + context)', tool: 'Bash', command: 'git diff', text: fx.diffPayload, mustContain: 'shieldedDispatch_0' },
  ];

  for (const c of cases) {
    const isMcp = c.tool.startsWith('mcp__');
    const makeInput = () => ({
      tool_name: c.tool,
      tool_input: c.command ? { command: c.command } : {},
      tool_response: isMcp ? [{ type: 'text', text: c.text }] : c.text,
      session_id: 'bench',
    });

    const t0 = performance.now();
    const rLossless = losslessSlimmer.apply(makeInput(), { botId: 'bench-lossless', strong: false });
    const t1 = performance.now();
    const rStrong = strongSlimmer.apply(makeInput(), { botId: 'bench-strong', strong: true });
    const t2 = performance.now();

    const outLossless = rLossless ? (isMcp ? rLossless.output[0].text : rLossless.output) : c.text;
    const outStrong = rStrong ? (isMcp ? rStrong.output[0].text : rStrong.output) : c.text;

    assert.ok(outStrong.includes(c.mustContain), `Strong output for ${c.name} must preserve critical signal "${c.mustContain}"`);

    // Verify spill-to-disk exact recall when strong compression spilled to a file
    const fileMatch = /Full (?:output|JSON)|Page text/.test(outStrong) ? outStrong.match(/(\/[^\s\]]+\.txt)/) : null;
    if (fileMatch) {
      const slice = readSpillSlice(spillDir, fileMatch[1], { startLine: 1, endLine: 5 });
      assert.ok(slice.totalLines > 0 && slice.text.length > 0, `Spill file for ${c.name} must be readable`);
      const hit = grepSpill(spillDir, fileMatch[1], c.mustContain);
      assert.ok(hit.matches >= 1, `Spill grep for ${c.name} must locate "${c.mustContain}"`);
    }

    rows.push({
      workload: c.name,
      rawChars: c.text.length,
      losslessChars: outLossless.length,
      strongChars: outStrong.length,
      strongReductionPct: +(((c.text.length - outStrong.length) / c.text.length) * 100).toFixed(1),
      strongMs: +(t2 - t1).toFixed(2),
      losslessMs: +(t1 - t0).toFixed(2),
    });
  }

  // 6. Browser Tab Context 12-turn sequence (lossless roundtrip proof + strong)
  let rawTabChars = 0;
  let losslessTabChars = 0;
  let strongTabChars = 0;
  let reconstructed = null;
  const tabStart = performance.now();
  for (const block of fx.tabBlocks) {
    rawTabChars += block.length;
    const rl = losslessSlimmer.apply(
      { tool_name: 'mcp__claude-in-chrome__click', tool_response: [{ type: 'text', text: block }], session_id: 'tab-l' },
      { botId: 'tab-l', strong: false },
    );
    const outL = rl ? rl.output[0].text : block;
    losslessTabChars += outL.length;
    reconstructed = reconstructed ? applyTabDelta(reconstructed, outL) : parseTabs(outL);
    assert.deepEqual(reconstructed, parseTabs(block), 'Browser tab delta must reconstruct identically');

    const rs = strongSlimmer.apply(
      { tool_name: 'mcp__claude-in-chrome__click', tool_response: [{ type: 'text', text: block }], session_id: 'tab-s' },
      { botId: 'tab-s', strong: true },
    );
    strongTabChars += (rs ? rs.output[0].text : block).length;
  }
  const tabMs = performance.now() - tabStart;

  rows.push({
    workload: 'Browser Tab Context (12 turns)',
    rawChars: rawTabChars,
    losslessChars: losslessTabChars,
    strongChars: strongTabChars,
    strongReductionPct: +(((rawTabChars - strongTabChars) / rawTabChars) * 100).toFixed(1),
    strongMs: +(tabMs / 2).toFixed(2),
    losslessMs: +(tabMs / 2).toFixed(2),
  });

  const totals = rows.reduce(
    (a, r) => ({
      rawChars: a.rawChars + r.rawChars,
      losslessChars: a.losslessChars + r.losslessChars,
      strongChars: a.strongChars + r.strongChars,
      strongMs: a.strongMs + r.strongMs,
    }),
    { rawChars: 0, losslessChars: 0, strongChars: 0, strongMs: 0 },
  );
  const losslessPct = +(((totals.rawChars - totals.losslessChars) / totals.rawChars) * 100).toFixed(1);
  const strongPct = +(((totals.rawChars - totals.strongChars) / totals.rawChars) * 100).toFixed(1);
  const estTokensSaved = Math.round((totals.rawChars - totals.strongChars) * TOKENS_PER_CHAR.other);

  console.log('| Workload | Raw chars | Lossless | Strong | Strong savings | Time (ms) |');
  console.log('|---|---:|---:|---:|---:|---:|');
  for (const r of rows) {
    console.log(
      `| ${r.workload} | ${r.rawChars.toLocaleString('en-US')} | ${r.losslessChars.toLocaleString('en-US')} | ${r.strongChars.toLocaleString('en-US')} | ${r.strongReductionPct}% | ${r.strongMs} ms |`,
    );
  }
  console.log(
    `| **Total** | **${totals.rawChars.toLocaleString('en-US')}** | **${totals.losslessChars.toLocaleString('en-US')} (-${losslessPct}%)** | **${totals.strongChars.toLocaleString('en-US')}** | **${strongPct}% (~${estTokensSaved.toLocaleString('en-US')} tokens)** | **${totals.strongMs.toFixed(1)} ms** |`,
  );

  if (CHECK) {
    assert.ok(strongPct >= 60, `Expected strong reduction >= 60%, got ${strongPct}%`);
    assert.ok(totals.strongMs < 2000, `Expected total benchmark time < 2000ms, got ${totals.strongMs}ms`);
    console.log('BENCHMARK CHECK OK');
  }
} finally {
  fs.rmSync(spillDir, { recursive: true, force: true });
}
