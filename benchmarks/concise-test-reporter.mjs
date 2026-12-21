const MAX_FAILURES = 3;

function firstLine(value, limit) {
  return value.split(/[\r\n]/, 1)[0].slice(0, limit);
}

export default async function* conciseTestReporter(events) {
  let failures = 0;
  let summary;
  const diagnostics = {};

  for await (const { type, data } of events) {
    if (type === 'test:fail' && !data.todo) {
      const error = data.details?.error;
      if (error?.failureType === 'subtestsFailed') continue;

      failures++;
      if (failures <= MAX_FAILURES) {
        const name = firstLine(data.name, 120);
        const message = firstLine(error?.message ?? 'No error message', 200);
        yield `Failure: ${name} | ${message}\n`;
      }
    }

    if (type === 'test:summary' && !data.file) {
      summary = data;
    }

    // Early Node 22 releases publish aggregate counts as root diagnostics.
    if (type === 'test:diagnostic' && data.nesting === 0 && !data.file) {
      const count = /^(tests|pass|fail|skipped|cancelled|todo) (\d+)$/.exec(data.message);
      if (count) diagnostics[count[1]] = Number(count[2]);
    }
  }

  const { tests, passed, failed, skipped, cancelled, todo } = summary?.counts ?? {
    ...diagnostics,
    passed: diagnostics.pass,
    failed: diagnostics.fail,
  };
  const success = summary?.success ?? (failed === 0 && cancelled === 0);
  yield `Status: ${success ? 'PASS' : 'FAIL'}. Tests: ${tests}; passed: ${passed}; failed: ${failed}; skipped: ${skipped}; cancelled: ${cancelled}; todo: ${todo}.\n`;
  if (failures > MAX_FAILURES) yield `Additional failures: ${failures - MAX_FAILURES}.\n`;
}
