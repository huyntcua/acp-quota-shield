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
  assert.equal(isViewer('cat README.md 2>/dev/null', 'Bash'), true);
  assert.equal(isViewer('sed -n 1,40p src/index.mjs', 'Bash'), true);
  assert.equal(isViewer('npm test', 'Bash'), false);

  // Heredoc writes (`cat > file <<EOF`) and heredoc body keywords must not trigger isViewer
  assert.equal(
    isViewer("cat > query.sql <<'EOF'\nselect * from jobs;\nopen('x')\nEOF\nrg -n status logs.txt", 'Bash'),
    false,
  );
  // Real `cat` after a heredoc write must still be protected as a viewer
  assert.equal(
    isViewer("cat > query.sql <<'EOF'\nselect 1;\nEOF\ncat src/index.mjs", 'Bash'),
    true,
  );
  // In-place `sed -i` / `--in-place` mutates files rather than displaying them
  assert.equal(isViewer("sed -i '' 's/old/new/g' src/app.mjs && git diff", 'Bash'), false);
  assert.equal(isViewer("sed --in-place 's/old/new/g' src/app.mjs && git diff", 'Bash'), false);
});

test('crush: compresses single-file grep results, preserves rare errors, and ignores timestamps', () => {
  const lines = [];
  for (let i = 1; i <= 90; i++) {
    const ln = i * 12;
    if (i === 44) lines.push(`${ln}:  throw new Error('token budget overflow');`);
    else lines.push(`${ln}:  const token_${i} = normalizeToken(input, options); // handler step ${i}`);
  }
  const raw = lines.join('\n');
  const r = crush(raw, { command: 'rg -n normalizeToken src/engine.mjs', tool: 'Bash' });
  assert.ok(r && r.kind === 'search');
  assert.ok(r.body.length < raw.length * 0.4);
  assert.match(r.body, /Single-file search \(90 matches/);
  assert.match(r.body, /token budget overflow/);

  // Medium single-file grep with heavy context lines (< 3KB) trims context while keeping all matches
  const ctxLines = [];
  for (let i = 0; i < 8; i++) {
    const base = 100 + i * 20;
    ctxLines.push(`${base - 2}-  // preceding boilerplate comment line for context padding ${i}`);
    ctxLines.push(`${base - 1}-  const prev_${i} = prepareContext(state, config, flags);`);
    ctxLines.push(`${base}:  const matched_${i} = resolveTarget(item_${i});`);
    ctxLines.push(`${base + 1}-  const next_${i} = finalizeContext(state, config, flags);`);
    ctxLines.push(`${base + 2}-  // trailing boilerplate comment line for context padding ${i}`);
  }
  const ctxRaw = ctxLines.join('\n');
  assert.ok(ctxRaw.length > 1500 && ctxRaw.length < 3000);
  const rc = crush(ctxRaw, { command: 'rg -n -C 2 resolveTarget src/app.mjs', tool: 'Bash' });
  assert.ok(rc && rc.kind === 'search');
  for (let i = 0; i < 8; i++) assert.ok(rc.body.includes(`matched_${i}`), `Match ${i} must be preserved`);
  assert.ok(rc.body.length < ctxRaw.length * 0.5);

  // Medium multi-file grep (< 3KB) with repeated long path groups losslessly
  const longPath = 'packages/core/src/services/authentication/providers/oauth/token-validator.mjs';
  const mfRaw = Array.from({ length: 24 }, (_, i) => `${longPath}:${10 + i * 5}:  validate(${i});`).join('\n');
  assert.ok(mfRaw.length > 1800 && mfRaw.length < 3000);
  const rmf = crush(mfRaw, { command: 'rg -n validate packages', tool: 'Bash' });
  assert.ok(rmf && rmf.kind === 'search' && rmf.lossy === false);
  assert.ok(rmf.body.length < mfRaw.length * 0.5);

  // Timestamp-prefixed lines (HH:MM:SS) must not be misclassified as single-file grep
  const tsLog = Array.from({ length: 40 }, (_, i) => `${String(10 + Math.floor(i / 20)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00 worker heartbeat ok ${i}`).join('\n');
  const rts = crush(tsLog, { command: 'app --logs', tool: 'Bash' });
  assert.notEqual(rts?.kind, 'search');
});

test('crush: handles single-hunk lockfile diffs and context-heavy medium diffs without dropping changes', () => {
  // Single-hunk lockfile diff
  const lockDiff = [
    'diff --git a/package-lock.json b/package-lock.json',
    'index 1111111..2222222 100644',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1,60 +1,60 @@',
    ...Array.from({ length: 30 }, (_, i) => `-    "dep-${i}": "1.0.${i}",\n+    "dep-${i}": "1.1.${i}",`),
  ].join('\n');
  const rLock = crush(lockDiff, { command: 'git diff', tool: 'Bash' });
  assert.ok(rLock && rLock.kind === 'diff');
  assert.match(rLock.body, /lock\/generated file/);
  assert.ok(rLock.body.length < lockDiff.length * 0.3);

  // Medium context-heavy diff (3-5 KB) keeps every +/- line and marks allChangesKept
  const medDiff = Array.from({ length: 5 }, (_, i) => [
    `diff --git a/src/service_${i}.mjs b/src/service_${i}.mjs`,
    `index aaaaaaa..bbbbbbb 100644`,
    `--- a/src/service_${i}.mjs`,
    `+++ b/src/service_${i}.mjs`,
    `@@ -10,12 +10,12 @@ export function handle_${i}(req, res) {`,
    ...Array.from({ length: 5 }, (_, k) => `   const unchangedContextLine_${i}_${k} = loadConfigValue('option_${k}', defaults);`),
    `-  return oldHandler(${i});`,
    `+  return newHandler(${i});`,
    ...Array.from({ length: 5 }, (_, k) => `   const trailingContextLine_${i}_${k} = recordMetricValue('metric_${k}', req.id);`),
  ].join('\n')).join('\n');
  assert.ok(medDiff.length > 3500 && medDiff.length < 6000);
  const rMed = crush(medDiff, { command: 'git diff', tool: 'Bash' });
  assert.ok(rMed && rMed.kind === 'diff' && rMed.allChangesKept === true);
  assert.ok(rMed.body.length < medDiff.length * 0.5);
  for (let i = 0; i < 5; i++) {
    assert.ok(rMed.body.includes(`-  return oldHandler(${i});`));
    assert.ok(rMed.body.includes(`+  return newHandler(${i});`));
  }
});

test('crush: bounds retained diff metadata and skips repeated or long comments', () => {
  const diff = Array.from({ length: 7 }, (_, i) => [
    `--- a/src/worker-${i}.js`,
    `+++ b/src/worker-${i}.js`,
    '@@ -1,8 +1,8 @@',
    ' // Category: worker',
    ` // Oversized: ${String(i).repeat(150)}`,
    ` // Owner: queue-${i}`,
    ` // Rollout: wave-${i}`,
    ` const fallback = loadFallbackPolicy(context, defaults, entry${i});`,
    '- enableLegacyDispatch();',
    '+ enableQueuedDispatch();',
    ` const state = restorePreviousStateFromStorage(context, entry${i});`,
    ' finishDispatch();',
  ].join('\n')).join('\n');
  const result = crush(diff, { command: 'git diff', tool: 'Bash' });
  assert.equal(result.kind, 'diff');
  assert.equal(result.allChangesKept, true);
  assert.doesNotMatch(result.body, /Category:|Oversized:|Rollout:/);
  assert.deepEqual(result.body.match(/Owner: queue-\d/g), [0, 1, 2, 3].map(i => `Owner: queue-${i}`));
  assert.equal(result.body.match(/^\+ enableQueuedDispatch\(\);$/gm).length, 7);
});

test('crush: parses borderless and dashed SQL query tables and keeps outlier rows', () => {
  // Borderless pipe-separated SQL output (e.g., JDBC / sqlplus formatted dump)
  const borderlessSql = [
    'ID | TENANT_KEY | STATUS | LATENCY_MS | RETRIES',
    ...Array.from(
      { length: 120 },
      (_, i) =>
        `${1000 + i} | tenant_${i % 5} | ${i === 77 ? 'ERROR' : 'ACTIVE'} | ${i === 77 ? 9850 : 14 + (i % 6)} | ${i === 77 ? 9 : 0}`,
    ),
    '120 rows selected.',
  ].join('\n');
  const r1 = crush(borderlessSql, { command: 'sqlplus @query.sql', tool: 'Bash' });
  assert.ok(r1 && r1.kind === 'table', `Expected table kind for borderless SQL, got ${r1?.kind}`);
  assert.ok(r1.body.length < borderlessSql.length * 0.45);
  assert.match(r1.body, /ERROR/);
  assert.match(r1.body, /120 rows selected/);

  // Dashed-rule SQL table without `+` or `|` in the separator line
  const dashedSql = [
    'JOB_ID | REGION | DURATION_MS | STATE',
    '----------------------------------------------',
    ...Array.from(
      { length: 80 },
      (_, i) => `job_${String(i).padStart(3, '0')} | eu-west | ${i === 42 ? 8400 : 20 + (i % 5)} | ${i === 42 ? 'FAILED' : 'DONE'}`,
    ),
    '(80 rows)',
  ].join('\n');
  const r2 = crush(dashedSql, { command: 'psql -f report.sql', tool: 'Bash' });
  assert.ok(r2 && r2.kind === 'table', `Expected table kind for dashed SQL, got ${r2?.kind}`);
  assert.match(r2.body, /FAILED/);
  assert.match(r2.body, /\(80 rows\)/);
});

test('crush: folds repetitive JVM/Tomcat/Spring stack frames while preserving app frames and Caused by', () => {
  const stack = [
    'java.lang.IllegalStateException: Request validation failed for tenant=42',
    '    at com.acme.app.web.OrderController.submit(OrderController.java:142)',
    '    at com.acme.app.web.OrderService.process(OrderService.java:88)',
    '    at org.springframework.web.method.support.InvocableHandlerMethod.doInvoke(InvocableHandlerMethod.java:205)',
    '    at org.springframework.web.method.support.InvocableHandlerMethod.invokeForRequest(InvocableHandlerMethod.java:150)',
    '    at org.springframework.web.servlet.mvc.method.annotation.ServletInvocableHandlerMethod.invokeAndHandle(ServletInvocableHandlerMethod.java:117)',
    '    at org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerAdapter.invokeHandlerMethod(RequestMappingHandlerAdapter.java:895)',
    '    at org.springframework.web.servlet.DispatcherServlet.doDispatch(DispatcherServlet.java:1072)',
    '    at org.apache.catalina.core.ApplicationFilterChain.internalDoFilter(ApplicationFilterChain.java:178)',
    '    at org.apache.catalina.core.ApplicationFilterChain.doFilter(ApplicationFilterChain.java:153)',
    '    at org.apache.catalina.core.StandardWrapperValve.invoke(StandardWrapperValve.java:168)',
    '    at org.apache.catalina.core.StandardContextValve.invoke(StandardContextValve.java:90)',
    '    at org.apache.catalina.core.StandardHostValve.invoke(StandardHostValve.java:130)',
    '    at org.apache.coyote.http11.Http11Processor.service(Http11Processor.java:395)',
    '    at org.apache.tomcat.util.net.NioEndpoint$SocketProcessor.doRun(NioEndpoint.java:1740)',
    '    at java.base/java.util.concurrent.ThreadPoolExecutor.runWorker(ThreadPoolExecutor.java:1144)',
    '    at java.base/java.lang.Thread.run(Thread.java:1583)',
    'Caused by: java.sql.SQLIntegrityConstraintViolationException: ORA-00001: unique constraint violated',
    '    at com.acme.app.repo.OrderRepository.insert(OrderRepository.java:64)',
    '    at org.hibernate.engine.jdbc.spi.SqlExceptionHelper.convert(SqlExceptionHelper.java:113)',
    '    at org.hibernate.engine.jdbc.spi.SqlExceptionHelper.convert(SqlExceptionHelper.java:99)',
    '    at org.hibernate.internal.SessionImpl.firePersist(SessionImpl.java:756)',
    '    at org.hibernate.internal.SessionImpl.persist(SessionImpl.java:742)',
    '    at org.springframework.data.jpa.repository.support.SimpleJpaRepository.save(SimpleJpaRepository.java:619)',
    '    at java.base/jdk.internal.reflect.DirectMethodHandleAccessor.invoke(DirectMethodHandleAccessor.java:103)',
    '    at java.base/java.lang.reflect.Method.invoke(Method.java:580)',
    '    ... 14 more',
  ].join('\n');

  const r = crush(stack, { command: 'mvn test', tool: 'Bash' });
  assert.ok(r && r.kind === 'log', `Expected log kind for JVM stacktrace, got ${r?.kind}`);
  assert.ok(r.body.length < stack.length * 0.55, `Expected stacktrace to shrink well, got ${r.body.length}/${stack.length}`);
  assert.match(r.body, /IllegalStateException: Request validation failed/);
  assert.match(r.body, /OrderController\.java:142/);
  assert.match(r.body, /Caused by: java\.sql\.SQLIntegrityConstraintViolationException/);
  assert.match(r.body, /OrderRepository\.java:64/);
  assert.match(r.body, /JVM\/framework internals/);
});
