import test from 'node:test';
import assert from 'node:assert/strict';
import { crush, htmlToText, isViewer, readJson, relayJson, splitCsv, wrapLong, NOTE_MARK } from '../src/shield/crush.mjs';

test('crush: summarizes large CI logs while keeping error and stack trace lines', () => {
  const lines = [];
  for (let i = 0; i < 400; i++) lines.push(`2026-12-16T00:00:00Z INFO ok step ${i} elapsed=${i % 9}ms`);
  lines.push('2026-12-16T00:05:00Z ERROR TypeError: cannot read properties of undefined');
  lines.push('    at parseFrame (src/bridge/acp.mjs:210:11)');
  for (let i = 0; i < 200; i++) lines.push(`2026-12-16T00:06:00Z INFO cleanup ${i} ok`);
  const r = crush(lines.join('\n'), { command: 'npm test', tool: 'Bash' });
  assert.ok(r && r.body.length < 3000);
  assert.match(r.body, /TypeError: cannot read properties of undefined/);
  assert.equal(NOTE_MARK, 'Shortened by Quota Shield');
});

test('crush: compresses JSON arrays with anomalies and supports relayJson line-breaking', () => {
  const items = Array.from({ length: 180 }, (_, i) => ({
    id: i + 1,
    status: i === 99 ? 'failed' : 'passed',
    duration_ms: i === 99 ? 9876 : 10 + (i % 5),
    suite: `suite_${i % 6}`,
  }));
  const raw = JSON.stringify(items);
  const r = crush(raw, { tool: 'mcp__ci__jobs' });
  assert.ok(r && r.kind === 'json');
  assert.match(r.body, /failed/);

  const relaid = relayJson(raw);
  assert.ok(relaid && relaid.split('\n').length > 100);
  assert.deepEqual(JSON.parse(relaid), items);
  assert.deepEqual(readJson(raw).v, items);
});

test('crush: summarizes CSV and Markdown tables with column statistics and keeps error rows', () => {
  const csv = [
    'job_id,region,latency_ms,status',
    ...Array.from({ length: 200 }, (_, i) => `job-${i},us-west,${i === 120 ? 9500 : 20 + (i % 6)},${i === 120 ? 'ERROR' : 'OK'}`),
  ].join('\n');
  const rc = crush(csv, { command: 'curl -s jobs.csv', tool: 'Bash' });
  assert.ok(rc && rc.kind === 'table');
  assert.match(rc.body, /ERROR/);
  assert.deepEqual(splitCsv('a,"b,c",d', ','), ['a', 'b,c', 'd']);

  // Regression: CSV rows starting with ISO-8601 timestamps (containing colons) must be detected as tables, not grep hits
  const isoCsv = [
    'timestamp,service,region,p50_ms,p99_ms,status',
    ...Array.from(
      { length: 200 },
      (_, i) =>
        `2026-12-16T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z,api-gateway,us-east-1,${i === 142 ? 890 : 18 + (i % 4)},${i === 142 ? 4850 : 41 + (i % 7)},${i === 142 ? 'ERROR' : 'OK'}`,
    ),
  ].join('\n');
  const rIso = crush(isoCsv, { command: 'curl -s ts-metrics.csv', tool: 'Bash' });
  assert.ok(rIso && rIso.kind === 'table', `Expected table kind for ISO-8601 CSV, got ${rIso?.kind}`);
  assert.match(rIso.body, /ERROR/);

  const md = [
    '| id | env | latency | status |',
    '|---|---|---|---|',
    ...Array.from({ length: 150 }, (_, i) => `| ${i} | prod | ${i === 80 ? 8800 : 12 + (i % 4)} | ${i === 80 ? 'FAIL' : 'PASS'} |`),
  ].join('\n');
  const rm = crush(md, { command: 'report --md', tool: 'Bash' });
  assert.ok(rm && rm.kind === 'table');
  assert.match(rm.body, /FAIL/);
});

test('crush: groups grep results by file and trims large unified diffs', () => {
  const grep = Array.from({ length: 240 }, (_, i) => `src/mod_${i % 10}.mjs:${10 + i}: const x = compute(${i});`).join('\n');
  const rg = crush(grep, { command: 'rg compute src', tool: 'Bash' });
  assert.ok(rg && rg.kind === 'search');
  assert.match(rg.body, /src\/mod_0\.mjs/);

  const hunks = Array.from({ length: 40 }, (_, i) => [
    `diff --git a/src/f${i}.mjs b/src/f${i}.mjs`,
    `--- a/src/f${i}.mjs`,
    `+++ b/src/f${i}.mjs`,
    `@@ -1,14 +1,14 @@`,
    ...Array.from({ length: 6 }, (_, k) => ` context line ${k}`),
    `-const oldVal = ${i};`,
    `+const newVal = ${i + 1};`,
    ...Array.from({ length: 6 }, (_, k) => ` trailing context ${k}`),
  ].join('\n')).join('\n');
  const rd = crush(hunks, { command: 'git diff', tool: 'Bash' });
  assert.ok(rd && rd.body.length < hunks.length);
});

test('crush: converts HTML pages to clean text with outline and preserves saved text', () => {
  const sections = Array.from({ length: 15 }, (_, i) => `<h2>Heading ${i + 1}</h2><p>${'Readable paragraph sentence explaining protocol behavior. '.repeat(12)}</p>`).join('\n');
  const html = `<!doctype html><html><head><title>Spec</title><style>.x{color:red}</style><script>var secret=1;</script></head><body><main><h1>Main Title</h1>${sections}</main></body></html>`;
  const plain = htmlToText(html);
  assert.ok(plain.text.includes('Main Title'));
  assert.ok(!plain.text.includes('var secret=1'));
  const rh = crush(html, { tool: 'mcp__fetch__get' });
  assert.ok(rh && rh.body.includes('Main Title') && !rh.body.includes('var secret=1'));

  const hugeSections = Array.from({ length: 30 }, (_, i) => `<h2>Section ${i + 1}</h2><p>${`Detailed specification paragraph ${i + 1} covering framing and retries. `.repeat(16)}</p>`).join('\n');
  const hugeHtml = `<!doctype html><html><head><title>Large Spec</title></head><body><main><h1>Large Title</h1>${hugeSections}</main></body></html>`;
  const rhBig = crush(hugeHtml, { tool: 'mcp__fetch__get' });
  assert.ok(rhBig && rhBig.saved && rhBig.saved.includes('Large Title'));
});

test('crush: wraps ultra-long lines without dropping characters and detects viewer commands', () => {
  const long = 'a'.repeat(5000);
  const wrapped = wrapLong(long);
  assert.ok(wrapped.split('\n').every((l) => l.length <= 2000));
  assert.equal(wrapped.replace(/\n/g, ''), long);

  assert.equal(isViewer('cat README.md', 'Bash'), true);
  assert.equal(isViewer('sed -n 1,40p src/index.mjs', 'Bash'), true);
  assert.equal(isViewer('npm test', 'Bash'), false);
});
