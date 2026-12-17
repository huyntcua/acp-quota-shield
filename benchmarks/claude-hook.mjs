import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: { model } } = parseArgs({ options: { model: { type: 'string' } } });
const apiKey = model ? process.env.ANTHROPIC_API_KEY : null;
if (model && !apiKey) throw new Error('--model requires ANTHROPIC_API_KEY to call the Anthropic token-counting API');

const bin = fileURLToPath(new URL('../bin/acp-quota-shield.mjs', import.meta.url));
const fixtures = [
  {
    name: 'ci-log',
    command: 'npm test',
    stdout: Array.from({ length: 700 }, (_, i) => i === 350
      ? '2026-01-01T09:00:00Z ERROR AssertionError: expected 200, got 503'
      : `2026-01-01T09:00:00Z INFO [worker-1] passed test case ${i} in 12ms`).join('\n'),
    stderr: 'Test job exited with code 1.',
    marker: 'AssertionError: expected 200, got 503',
  },
  {
    name: 'grep',
    command: 'rg -n request src',
    stdout: Array.from({ length: 240 }, (_, i) => i === 117
      ? 'src/module5.js:117: ERROR route rejected request'
      : `src/module${Math.floor(i / 20)}.js:${i}:  return request.handler(context);`).join('\n'),
    marker: 'ERROR route rejected request',
  },
  { name: 'small-output', command: 'git status --short', stdout: ' M src/index.js\n' },
  { name: 'viewer', command: 'cat example.txt', stdout: Array.from({ length: 220 }, (_, i) => `entry ${i}\n`).join('') },
];

async function countTokens(command, output) {
  const response = await fetch('https://api.anthropic.com/v1/messages/count_tokens', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      tools: [{ name: 'Bash', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }],
      messages: [
        { role: 'user', content: 'Summarize the result of this developer command.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fixture', name: 'Bash', input: { command } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture', content: JSON.stringify(output) }] },
      ],
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Token counting failed (HTTP ${response.status})`);
  const { input_tokens: tokens } = await response.json();
  assert.ok(Number.isInteger(tokens) && tokens > 0, 'Expected a positive input token count');
  return tokens;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-claude-bench-'));
const rows = [];
try {
  for (const [index, fixture] of fixtures.entries()) {
    const raw = { stdout: fixture.stdout, stderr: fixture.stderr ?? '', interrupted: false, isImage: false };
    const spillDir = path.join(tmp, fixture.name);
    const reply = execFileSync(process.execPath, [bin, 'hook', '--strong', '--spill-dir', spillDir], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: fixture.command },
        tool_response: raw,
        session_id: fixture.name,
      }),
      encoding: 'utf8',
    });
    const shielded = reply ? JSON.parse(reply).hookSpecificOutput.updatedToolOutput : raw;
    assert.deepEqual({ ...shielded, stdout: raw.stdout }, raw, fixture.name);
    if (fixture.marker) {
      assert.ok(shielded.stdout.length < raw.stdout.length && shielded.stdout.includes(fixture.marker), fixture.name);
      const spillFiles = fs.readdirSync(spillDir, { recursive: true }).filter(file => file.endsWith('.txt'));
      assert.equal(spillFiles.length, 1, fixture.name);
      const file = path.join(spillDir, spillFiles[0]);
      assert.equal(fs.readFileSync(file, 'utf8'), raw.stdout, fixture.name);
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    } else {
      assert.equal(shielded.stdout, raw.stdout, fixture.name);
    }

    const row = {
      fixture: fixture.name,
      rawChars: raw.stdout.length + raw.stderr.length,
      shieldedChars: shielded.stdout.length + shielded.stderr.length,
      rawInputTokens: null,
      shieldedInputTokens: null,
    };
    if (model) {
      // Alternate order between pairs while holding the request envelope fixed.
      const arms = [['rawInputTokens', raw], ['shieldedInputTokens', shielded]];
      if (index % 2) arms.reverse();
      for (const [key, output] of arms) row[key] = await countTokens(fixture.command, output);
    }
    rows.push(row);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
const totals = {
  rawChars: sum('rawChars'),
  shieldedChars: sum('shieldedChars'),
  rawInputTokens: model ? sum('rawInputTokens') : null,
  shieldedInputTokens: model ? sum('shieldedInputTokens') : null,
};
console.log(JSON.stringify({ model: model ?? null, fixtures: rows, totals }, null, 2));
