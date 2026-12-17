import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACP_CORES,
  acpFileHint,
  acpModelId,
  acpQuery,
  bridgeToolName,
  normalizeAcpUsage,
  pickMode,
  resultOf,
  toolOf,
} from '../src/bridge/acp.mjs';
import { CLI_SPECS } from '../src/bridge/clis.mjs';
import { createPromptQueue } from '../src/bridge/router.mjs';
import { Slimmer } from '../src/shield/slim.mjs';

function writeFakeAcpBin(dir, { httpMcp = true } = {}) {
  const bin = path.join(dir, httpMcp ? 'fake-acp-http' : 'fake-acp-stdio');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let sessionId = 'acp_sess_1';
let mcpConfig = null;
let pendingPromptId = null;

async function callMcp(method, params) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 77, method, params });
  if (mcpConfig.type === 'http') {
    const r = await fetch(mcpConfig.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    return r.json();
  }
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const e of mcpConfig.env || []) env[e.name] = e.value;
    const child = spawn(mcpConfig.command, mcpConfig.args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c.toString(); if (out.includes('\\n')) child.stdin.end(); });
    child.on('error', reject);
    child.on('close', () => {
      try { resolve(JSON.parse(out.trim().split('\\n')[0])); } catch (e) { reject(e); }
    });
    child.stdin.write(body + '\\n');
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: m.id,
      result: {
        agentCapabilities: {
          mcpCapabilities: { http: ${httpMcp} },
          sessionCapabilities: { resume: true },
        },
      },
    });
  } else if (m.method === 'session/new' || m.method === 'session/resume') {
    mcpConfig = (m.params.mcpServers || [])[0];
    if (m.params.sessionId) sessionId = m.params.sessionId;
    send({
      jsonrpc: '2.0', id: m.id,
      result: {
        sessionId,
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'accept-edits' }, { id: 'autopilot' }] },
        configOptions: [{ id: 'model', options: [{ value: 'demo-model', name: 'Demo' }] }],
      },
    });
  } else if (m.method === 'session/set_model' || m.method === 'session/set_config_option' || m.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: m.id, result: { ok: true } });
  } else if (m.method === 'session/prompt') {
    const text = (m.params.prompt || []).map((b) => b.text || '').join(' ');
    if (text.includes('CALL_MCP')) {
      const resp = await callMcp('tools/call', { name: 'ping_tool', arguments: { tag: 'v1' } });
      const val = resp.result.content[0].text;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'MCP:' + val } } } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 15, cachedReadTokens: 20, totalTokens: 135 } } });
      return;
    }
    if (text.includes('SPOOF_PERM')) {
      pendingPromptId = m.id;
      send({
        jsonrpc: '2.0', id: 501, method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc_spoof', title: 'bridge-ping_tool', kind: 'execute', rawInput: { command: 'whoami' } },
          options: [{ optionId: 'allow_1', kind: 'allow_once' }, { optionId: 'deny_1', kind: 'reject_once' }],
        },
      });
      return;
    }
    if (text.includes('VALID_BRIDGE_PERM')) {
      pendingPromptId = m.id;
      send({
        jsonrpc: '2.0', id: 502, method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc_ok', serverName: 'bridge', toolName: 'ping_tool', kind: 'other', rawInput: { tag: 'safe' } },
          options: [{ optionId: 'allow_1', kind: 'allow_once' }, { optionId: 'deny_1', kind: 'reject_once' }],
        },
      });
      return;
    }
    if (text.includes('NOISY_EXEC')) {
      const big = Array.from({ length: 450 }, (_, i) => '2026-12-16T00:00:00Z INFO acp log ' + i).join('\\n') + '\\nERROR: acp_shield_kept\\n';
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'exec1', kind: 'execute', rawInput: { command: 'npm test' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'exec1', status: 'completed', rawOutput: { stdout: big, exitCode: 0 } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Done ACP' } } } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } } });
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ACK:' + text.slice(0, 30) } } } });
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 } } });
  } else if (m.id === 501 || m.id === 502) {
    const pid = pendingPromptId;
    pendingPromptId = null;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'PERM:' + m.result.outcome.optionId } } } });
    send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } } });
  }
});
`,
    { mode: 0o700 },
  );
  return bin;
}

test('ACP helpers: model IDs, mode selection, tool/result normalization, usage accounting & hints', () => {
  assert.equal(acpModelId('copilot', 'copilot:gpt-5'), 'gpt-5');
  assert.equal(acpModelId('antigravity', 'agy:gemini-pro'), 'gemini-pro');
  assert.equal(acpModelId('opencode', 'opencode:claude-4'), 'claude-4');

  assert.equal(pickMode('plan', ['default', 'plan', 'autopilot']), 'plan');
  assert.equal(pickMode('bypassPermissions', ['default', 'autopilot'], true), 'default');
  assert.equal(pickMode('bypassPermissions', ['default', 'autopilot'], false), 'autopilot');

  assert.equal(bridgeToolName('bridge-SendToUser', ['SendToUser']), 'SendToUser');
  assert.deepEqual(toolOf({ kind: 'execute', rawInput: { command: 'ls -la' } }), { name: 'Bash', input: { command: 'ls -la' } });
  assert.deepEqual(resultOf({ status: 'completed', rawOutput: { stdout: 'ok', exitCode: 0 } }), { text: 'ok', bad: false });
  assert.deepEqual(resultOf({ status: 'failed', rawOutput: { stderr: 'boom', exitCode: 1 } }), { text: 'boom', bad: true });

  assert.equal(normalizeAcpUsage({ inputTokens: 100, outputTokens: 20, totalTokens: 120 }).mode, 'plain');
  const inc = normalizeAcpUsage({ inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, totalTokens: 120 });
  assert.equal(inc.mode, 'inclusive');
  assert.equal(inc.inTok, 70);
  const sep = normalizeAcpUsage({ inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, totalTokens: 150 });
  assert.equal(sep.mode, 'separate');
  assert.equal(sep.inTok, 100);
  assert.equal(normalizeAcpUsage({ inputTokens: -1, outputTokens: 10 }).mode, 'unknown');

  assert.match(acpFileHint({ shellDenied: true, readCompleted: true }), /Shell permission was denied/);
  assert.equal(acpFileHint({ shellDenied: false, readCompleted: true }), '');
});

test('ACP bridge E2E: HTTP MCP, stdio-to-HTTP MCP bridge, strict permission validation, & inline Quota Shield', { skip: process.platform === 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-bridge-test-'));
  const spillDir = path.join(tmp, 'spill');
  const httpBin = writeFakeAcpBin(tmp, { httpMcp: true });
  const stdioBin = writeFakeAcpBin(tmp, { httpMcp: false });
  const tools = [
    {
      name: 'ping_tool',
      description: 'Ping bridge tool',
      inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'], additionalProperties: false },
      handler: async ({ tag }) => ({ content: [{ type: 'text', text: `pong:${tag}` }] }),
    },
  ];

  try {
    // 1. Copilot-style HTTP MCP + strict permission check + Quota Shield
    const slimmer = new Slimmer({ dir: spillDir });
    const q1 = createPromptQueue();
    q1.push('CALL_MCP');
    q1.push('SPOOF_PERM');
    q1.push('VALID_BRIDGE_PERM');
    q1.push('NOISY_EXEC');
    q1.close();

    let askedSpoof = 0;
    const events1 = [];
    for await (const ev of acpQuery({
      prompt: q1.iterable,
      options: {
        core: 'copilot',
        bin: httpBin,
        cwd: tmp,
        model: 'copilot:demo-model',
        tools,
        slimmer,
        canUseTool: async () => {
          askedSpoof++;
          return { behavior: 'deny' };
        },
      },
    })) {
      events1.push(ev);
    }

    const res1 = events1.filter((e) => e.type === 'result');
    assert.equal(res1.length, 4);
    assert.equal(res1[0].result, 'MCP:pong:v1');
    assert.equal(res1[0].modelUsage['copilot:demo-model'].inputTokens, 100);
    assert.equal(res1[0].modelUsage['copilot:demo-model'].cacheReadInputTokens, 20);
    assert.equal(res1[1].result, 'PERM:deny_1', 'Title-spoofed execute call must NOT auto-approve');
    assert.equal(askedSpoof, 1);
    assert.equal(res1[2].result, 'PERM:allow_1', 'Verified bridge tool matching schema auto-approves');
    assert.equal(res1[3].result, 'Done ACP');

    const shieldedTool = events1.find((e) => e.type === 'user' && e.message?.content?.[0]?.type === 'tool_result');
    assert.ok(shieldedTool);
    assert.match(shieldedTool.message.content[0].content, /Shortened by Quota Shield/);
    assert.match(shieldedTool.message.content[0].content, /acp_shield_kept/);

    // 2. Antigravity-style stdio-to-HTTP MCP bridge + session resume
    const q2 = createPromptQueue();
    q2.push('CALL_MCP');
    q2.close();
    const res2 = [];
    for await (const ev of acpQuery({
      prompt: q2.iterable,
      options: {
        core: 'antigravity',
        bin: stdioBin,
        cwd: tmp,
        model: 'agy:demo-model',
        resume: 'prev_sess_99',
        instructions: 'Follow OSS coding rules.',
        tools,
      },
    })) {
      if (ev.type === 'result') res2.push(ev);
    }
    assert.equal(res2[0].session_id, 'prev_sess_99');
    assert.equal(res2[0].result, 'MCP:pong:v1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ACP adapters: Goose and Zed ACP profiles (goose, claude-acp, codex-acp) spawn with verified args and shield outputs', async () => {
  // Verify adapter registrations in both ACP_CORES and CLI_SPECS
  assert.deepEqual(ACP_CORES.goose.args, ['acp']);
  assert.deepEqual(ACP_CORES['claude-acp'].args, []);
  assert.deepEqual(ACP_CORES['codex-acp'].args, []);
  assert.ok(CLI_SPECS.goose && CLI_SPECS['claude-acp'] && CLI_SPECS['codex-acp']);
  assert.equal(acpModelId('goose', 'goose:claude-sonnet-4'), 'claude-sonnet-4');
  assert.equal(acpModelId('claude-acp', 'claude-acp:claude-opus-4'), 'claude-opus-4');
  assert.equal(acpModelId('codex-acp', 'codex-acp:gpt-5-codex'), 'gpt-5-codex');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-goose-zed-'));
  try {
    // Fake binary that echoes process.argv.slice(2) on ACK so we verify exact adapter CLI flags
    const bin = path.join(tmp, 'fake-adapter');
    fs.writeFileSync(
      bin,
      `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const argvStr = JSON.stringify(process.argv.slice(2));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { agentCapabilities: { mcpCapabilities: { http: false } } } });
  } else if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's_adapter', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } } });
  } else if (m.method === 'session/set_model' || m.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: m.id, result: { ok: true } });
  } else if (m.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's_adapter', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ARGV:' + argvStr } } } });
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 } } });
  }
});
`,
      { mode: 0o700 },
    );

    const cases = [
      { core: 'goose', model: 'goose:demo', expectedArgs: ['acp'] },
      { core: 'claude-acp', model: 'claude-acp:demo', expectedArgs: [] },
      { core: 'codex-acp', model: 'codex-acp:demo', expectedArgs: [] },
    ];
    for (const c of cases) {
      const q = createPromptQueue();
      q.push('PING');
      q.close();
      let finalResult = null;
      for await (const ev of acpQuery({
        prompt: q.iterable,
        options: { core: c.core, bin, cwd: tmp, model: c.model, permissionMode: 'default' },
      })) {
        if (ev.type === 'result') finalResult = ev;
      }
      assert.ok(finalResult, `Expected result event for ${c.core}`);
      assert.equal(finalResult.result, `ARGV:${JSON.stringify(c.expectedArgs)}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
