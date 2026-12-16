import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  codexEnv,
  codexHome,
  codexPolicy,
  codexQuery,
  toolSpecs,
  callTool,
  validCodexProfile,
} from '../src/bridge/codex.mjs';
import { webInput, webResult } from '../src/bridge/codex-web.mjs';
import { createPromptQueue } from '../src/bridge/router.mjs';
import { Slimmer } from '../src/shield/slim.mjs';

function writeFakeCodexBin(dir) {
  const bin = path.join(dir, 'fake-codex');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let threadId = 'thr_001';
let turnSeq = 0;
let pendingAsk = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    send({ id: m.id, result: { serverInfo: { name: 'fake-codex', version: '1.0.0' } } });
  } else if (m.method === 'account/read') {
    send({ id: m.id, result: { account: { email: 'dev@example.org' }, requiresOpenaiAuth: false } });
  } else if (m.method === 'thread/start') {
    send({ id: m.id, result: { thread: { id: threadId, model: m.params.model } } });
  } else if (m.method === 'thread/resume') {
    if (m.params.threadId === 'missing') {
      send({ id: m.id, error: { code: -32000, message: 'thread not found' } });
    } else {
      threadId = m.params.threadId;
      send({ id: m.id, result: { thread: { id: threadId, model: m.params.model } } });
    }
  } else if (m.method === 'thread/inject_items') {
    send({ id: m.id, result: { injected: m.params.items.length } });
  } else if (m.method === 'account/rateLimits/read') {
    send({ id: m.id, result: { ordinaryUsageAllowed: false, rateLimits: { resetsAt: 1799000000 } } });
  } else if (m.method === 'turn/steer') {
    send({ id: m.id, error: { code: -32000, message: 'busy' } });
  } else if (m.method === 'turn/start') {
    const turnId = 'turn_' + (++turnSeq);
    const text = (m.params.input || []).map((x) => x.text || '').join(' ');
    send({ id: m.id, result: { turn: { id: turnId, model: m.params.model } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId, model: m.params.model } } });

    if (text.includes('CALL_TOOL')) {
      send({ id: 901, method: 'item/tool/call', params: { threadId, tool: 'bridge__echo', arguments: { message: 'hello-tool' } } });
      pendingAsk = { turnId, type: 'tool' };
      return;
    }
    if (text.includes('DANGEROUS_CMD')) {
      send({ id: 902, method: 'item/commandExecution/requestApproval', params: { threadId, command: 'rm -rf /', reason: 'test red risk' } });
      pendingAsk = { turnId, type: 'cmd' };
      return;
    }
    if (text.includes('EDIT_FILE:')) {
      const fp = text.split('EDIT_FILE:')[1].trim();
      send({ method: 'item/started', params: { threadId, item: { id: 'fc1', type: 'fileChange', changes: [{ path: fp, diff: '+ok' }] } } });
      send({ id: 903, method: 'item/fileChange/requestApproval', params: { threadId, itemId: 'fc1', reason: 'edit file' } });
      pendingAsk = { turnId, type: 'edit' };
      return;
    }
    if (text.includes('NOISY_CMD')) {
      const big = Array.from({ length: 450 }, (_, i) => '2026-12-16T00:00:00Z INFO test line ' + i + ' ok').join('\\n') + '\\nERROR: codex_shield_signal\\n';
      send({ method: 'item/started', params: { threadId, item: { id: 'cmd1', type: 'commandExecution', command: 'npm test' } } });
      send({ method: 'item/completed', params: { threadId, item: { id: 'cmd1', type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 0, aggregatedOutput: big } } });
      send({ method: 'item/agentMessage/delta', params: { threadId, delta: 'Shielded!' } });
      send({ method: 'item/completed', params: { threadId, item: { id: 'msg1', type: 'agentMessage', text: 'Shielded!' } } });
      send({ method: 'thread/tokenUsage/updated', params: { threadId, tokenUsage: { total: { inputTokens: 200, outputTokens: 20, cachedInputTokens: 50 } } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      return;
    }
    if (text.includes('RATE_LIMIT')) {
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: 'quota hit' } } } });
      return;
    }
    send({ method: 'item/agentMessage/delta', params: { threadId, delta: 'Hi ' } });
    send({ method: 'item/agentMessage/delta', params: { threadId, delta: 'there' } });
    send({ method: 'item/completed', params: { threadId, item: { id: 'm1', type: 'agentMessage', text: 'Hi there' } } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  } else if (m.id === 901 || m.id === 902 || m.id === 903) {
    const turnId = pendingAsk.turnId;
    const summary = m.id === 901 ? m.result.contentItems[0].text : m.result.decision;
    pendingAsk = null;
    send({ method: 'item/completed', params: { threadId, item: { id: 'm_ask', type: 'agentMessage', text: 'RESULT:' + summary } } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  }
});
`,
    { mode: 0o700 },
  );
  return bin;
}

test('Codex helpers: profiles, env hygiene, policy mapping, dynamic tool validation, web normalization', async () => {
  assert.equal(validCodexProfile(1), true);
  assert.equal(validCodexProfile(5), true);
  assert.equal(validCodexProfile(6), false);
  assert.match(codexHome(3, { baseDir: '/tmp/cx-home' }), /profiles\/3$/);

  const envClean = codexEnv({ PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret', CODEX_FOO: '1', KEEP: 'yes' }, '/opt/bin/codex', '/tmp/h', { byok: false });
  assert.equal(envClean.OPENAI_API_KEY, undefined);
  assert.equal(envClean.CODEX_FOO, undefined);
  assert.equal(envClean.KEEP, 'yes');
  assert.equal(envClean.CODEX_HOME, '/tmp/h');

  const envByok = codexEnv({ OPENAI_API_KEY: 'sk-byok', OPENAI_ORG: 'drop' }, '/opt/bin/codex', '/tmp/h', { byok: true });
  assert.equal(envByok.OPENAI_API_KEY, 'sk-byok');
  assert.equal(envByok.OPENAI_ORG, undefined);

  assert.equal(codexPolicy('plan').approvalPolicy, 'never');
  assert.equal(codexPolicy('bypassPermissions').approvalPolicy, 'untrusted');
  assert.equal(codexPolicy('auto', ['/work']).sandboxPolicy.type, 'workspaceWrite');

  const tools = [
    {
      name: 'echo',
      description: 'Echo text',
      inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'], additionalProperties: false },
      handler: async ({ message }) => ({ content: [{ type: 'text', text: message.toUpperCase() }] }),
    },
  ];
  assert.equal(toolSpecs(tools)[0].name, 'bridge__echo');
  const okRes = await callTool(tools, 'bridge__echo', { message: 'abc' });
  assert.equal(okRes.success, true);
  assert.equal(okRes.contentItems[0].text, 'ABC');
  const badRes = await callTool(tools, 'bridge__echo', { message: 123 });
  assert.equal(badRes.success, false);

  assert.equal(webInput({ action: { type: 'search', queries: ['acp protocol'] } }).query, 'acp protocol');
  const wr = webResult({ results: [{ type: 'text_result', url: 'https://example.org', title: 'Example' }] });
  assert.equal(wr.bad, false);
  assert.match(wr.text, /1 URL/);
});

test('Codex bridge E2E: streaming, dynamic tools, Quota Shield inline, risk guard, symlink boundary & rate limit', { skip: process.platform === 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-test-'));
  const workDir = path.join(tmp, 'workspace');
  const spillDir = path.join(tmp, 'spill');
  fs.mkdirSync(workDir, { recursive: true });
  const bin = writeFakeCodexBin(tmp);

  try {
    // 1. Streaming + dynamic tool + inline Quota Shield compression
    const slimmer = new Slimmer({ dir: spillDir });
    const q = createPromptQueue();
    q.push('CALL_TOOL');
    q.push('NOISY_CMD');
    q.close();

    const events = [];
    const session = codexQuery({
      prompt: q.iterable,
      options: {
        bin,
        cwd: workDir,
        home: path.join(tmp, 'home1'),
        model: 'gpt-5-codex',
        permissionMode: 'auto',
        slimmer,
        tools: [
          {
            name: 'echo',
            description: 'Echo',
            inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
            handler: async ({ message }) => ({ content: [{ type: 'text', text: `echo:${message}` }] }),
          },
        ],
      },
    });
    for await (const ev of session) events.push(ev);

    const results = events.filter((e) => e.type === 'result');
    assert.equal(results.length, 2);
    assert.equal(results[0].result, 'RESULT:echo:hello-tool');
    assert.equal(results[1].result, 'Shielded!');

    const toolRes = events.find((e) => e.type === 'user' && e.message?.content?.[0]?.type === 'tool_result');
    assert.ok(toolRes);
    const body = toolRes.message.content[0].content;
    assert.match(body, /Shortened by Quota Shield/);
    assert.match(body, /codex_shield_signal/);

    // 2. bypassPermissions + red risk guard must still ask canUseTool
    let askedRed = false;
    const q2 = createPromptQueue();
    q2.push('DANGEROUS_CMD');
    q2.close();
    const res2 = [];
    for await (const ev of codexQuery({
      prompt: q2.iterable,
      options: {
        bin,
        cwd: workDir,
        home: path.join(tmp, 'home2'),
        model: 'gpt-5-codex',
        permissionMode: 'bypassPermissions',
        guard: async (_name, input) => (/rm -rf/.test(input.command) ? { level: 'red', reason: 'destructive' } : { level: 'green' }),
        canUseTool: async () => {
          askedRed = true;
          return { behavior: 'deny' };
        },
      },
    })) {
      if (ev.type === 'result') res2.push(ev);
    }
    assert.equal(askedRed, true);
    assert.equal(res2[0].result, 'RESULT:decline');

    // 3. acceptEdits allows inside workspace, denies symlink pointing outside
    const outsideFile = path.join(tmp, 'outside.txt');
    fs.writeFileSync(outsideFile, 'secret');
    const escapeLink = path.join(workDir, 'escape.txt');
    fs.symlinkSync(outsideFile, escapeLink);

    const q3 = createPromptQueue();
    q3.push('EDIT_FILE:' + path.join(workDir, 'safe.txt'));
    q3.push('EDIT_FILE:' + escapeLink);
    q3.close();
    const editPrompts = [];
    const res3 = [];
    for await (const ev of codexQuery({
      prompt: q3.iterable,
      options: {
        bin,
        cwd: workDir,
        home: path.join(tmp, 'home3'),
        model: 'gpt-5-codex',
        permissionMode: 'acceptEdits',
        canUseTool: async (_name, input) => {
          editPrompts.push(input.file_path);
          return { behavior: 'deny' };
        },
      },
    })) {
      if (ev.type === 'result') res3.push(ev);
    }
    assert.equal(res3[0].result, 'RESULT:accept', 'In-workspace edit should auto-approve under acceptEdits');
    assert.equal(res3[1].result, 'RESULT:decline', 'Symlink escaping workspace must NOT auto-approve');
    assert.equal(editPrompts.length, 1);

    // 4. Rate limit event triggers account/rateLimits/read snapshot
    const q4 = createPromptQueue();
    q4.push('RATE_LIMIT');
    const rlEvents = [];
    for await (const ev of codexQuery({
      prompt: q4.iterable,
      options: { bin, cwd: workDir, home: path.join(tmp, 'home4'), model: 'gpt-5-codex' },
    })) {
      rlEvents.push(ev);
      if (ev.type === 'rate_limit_event') q4.close();
    }
    assert.ok(rlEvents.some((e) => e.type === 'result' && e.rate_limited === true));
    assert.ok(rlEvents.some((e) => e.type === 'rate_limit_event' && e.rate_limit_info?.snapshot?.resetsAt === 1799000000));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
