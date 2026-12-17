// Agent Client Protocol (ACP) JSON-RPC bridge.
// Supports GitHub Copilot CLI, Antigravity CLI, OpenCode, Gemini CLI, and any
// custom ACP-compliant coding agent over line-delimited JSON-RPC 2.0 stdin/stdout.
// Automatically adapts between native HTTP MCP transport and stdio-to-HTTP MCP
// bridging, enforces host permission guards, normalizes token usage accounting,
// and optionally applies Quota Shield to tool outputs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { findCli, missingCli } from './clis.mjs';
import { guarded } from './dirs.mjs';
import { bridgeMcpServer, stdioBridgeServer } from './mcp-http.mjs';

const BRIDGE_TOOL_PREFIX = 'mcp__bridge__';
const RPC_MS = 30_000;

export const ACP_CORES = {
  copilot: {
    label: 'Copilot',
    bins: ['copilot'],
    args: ['--acp'],
    loginArgs: ['login'],
    prefix: 'copilot:',
  },
  antigravity: {
    label: 'Antigravity',
    bins: ['agy', 'antigravity'],
    args: ['acp'],
    loginArgs: ['login'],
    prefix: 'agy:',
  },
  opencode: {
    label: 'OpenCode',
    bins: ['opencode'],
    args: ['acp'],
    loginArgs: ['auth', 'login'],
    prefix: 'opencode:',
  },
  gemini: {
    label: 'Gemini CLI',
    bins: ['gemini'],
    args: ['--experimental-acp'],
    loginArgs: [],
    prefix: 'gemini:',
  },
  goose: {
    label: 'Goose',
    bins: ['goose'],
    args: ['acp'],
    loginArgs: ['configure'],
    prefix: 'goose:',
  },
  'claude-acp': {
    label: 'Zed Claude Code ACP',
    bins: ['claude-code-acp', 'claude-agent-acp'],
    args: [],
    loginArgs: [],
    prefix: 'claude-acp:',
  },
  'codex-acp': {
    label: 'Zed Codex ACP',
    bins: ['codex-acp'],
    args: [],
    loginArgs: [],
    prefix: 'codex-acp:',
  },
};

export const missingAcp = (core) => (ACP_CORES[core] ? missingCli(core) : `ACP runtime binary for "${core}" was not found.`);
export const findAcp = (core, env = process.env) => (ACP_CORES[core] ? findCli(core, env) : '');

export function acpModelId(core, model) {
  const s = String(model || '');
  const prefix = ACP_CORES[core]?.prefix || '';
  if (prefix && s.startsWith(prefix)) return s.slice(prefix.length);
  return s.replace(/^(?:copilot:|agy:|opencode:|gemini:|goose:|claude-acp:|codex-acp:|acp:)/, '');
}

export function bridgeToolName(title, names = []) {
  const s = String(title || '').trim();
  if (!s || !names.length) return '';
  const m = /(?:^|[\s:])(?:mcp_+)?(?:bridge|team)[-_]+([A-Za-z0-9_]+)\b/.exec(s);
  if (!m) return '';
  return names.find((n) => n === m[1] || n.toLowerCase() === m[1].toLowerCase()) || '';
}

export function toolOf(tc, names = []) {
  if (!tc || tc.kind === 'think') return null;
  const raw = tc.rawInput && typeof tc.rawInput === 'object' ? { ...tc.rawInput } : tc.rawInput;
  const matched = bridgeToolName(tc.title, names);
  if (matched) {
    const input = raw && typeof raw === 'object' ? { ...raw } : {};
    delete input.toolSummary;
    return { name: BRIDGE_TOOL_PREFIX + matched, input };
  }
  if (tc.kind === 'execute') {
    const command = (raw && (raw.command || raw.CommandLine || raw.cmd)) || tc.title || '';
    const input = { command: String(command) };
    if (raw?.description) input.description = String(raw.description);
    return { name: 'Bash', input };
  }
  if (tc.kind === 'edit') {
    const diffPath = (tc.content || []).find((c) => c?.type === 'diff' && c.path)?.path || '';
    const loc = (tc.locations || []).map((l) => l?.path).filter(Boolean).join(', ');
    const fp = loc || (raw && (raw.file_path || raw.fileName || raw.path)) || diffPath || '';
    const input = { file_path: String(fp) };
    if (raw && typeof raw.diff === 'string') input.diff = raw.diff;
    return { name: 'Edit', input };
  }
  return { name: tc.title || tc.kind || 'Tool', input: raw && typeof raw === 'object' ? raw : raw != null ? { raw } : {} };
}

export function resultOf(update) {
  const raw = update?.rawOutput;
  let bad = update?.status === 'failed' || update?.status === 'cancelled';
  if (raw && typeof raw === 'object') {
    if (typeof raw.exit_code === 'number' && raw.exit_code !== 0) bad = true;
    if (typeof raw.exitCode === 'number' && raw.exitCode !== 0) bad = true;
    const text = String(raw.output ?? raw.stdout ?? raw.stderr ?? raw.text ?? '');
    if (text) return { text, bad };
  } else if (typeof raw === 'string' && raw) {
    return { text: raw, bad };
  }
  const parts = [];
  for (const c of update?.content || []) {
    if (c?.type === 'content' && c.content?.text) parts.push(String(c.content.text));
    else if (c?.type === 'text' && c.text) parts.push(String(c.text));
    else if (c?.type === 'diff') parts.push(`${c.path || ''}${c.newText != null ? `\n+${c.newText}` : ''}`);
  }
  return { text: parts.join('\n'), bad };
}

const real = async (p) => guarded(p, () => fs.promises.realpath(p), { ms: 4000 });

async function inside(root, file) {
  try {
    const base = await real(root);
    let p = path.resolve(root, file);
    for (;;) {
      try {
        const rel = path.relative(base, await real(p));
        return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
      } catch (e) {
        if (e?.code !== 'ENOENT' || (await guarded(p, () => fs.promises.lstat(p), { ms: 4000 }).then(() => true, () => false))) return false;
        if (path.dirname(p) === p) return false;
        p = path.dirname(p);
      }
    }
  } catch {
    return false;
  }
}

const EFFORT_RANK = ['low', 'medium', 'high', 'xhigh', 'max'];
function pickEffort(want, options) {
  const vals = (options || []).map((x) => (typeof x === 'string' ? x : x.value));
  if (!want || !vals.length) return '';
  if (vals.includes(want)) return want;
  const idx = EFFORT_RANK.indexOf(want);
  if (idx < 0) return '';
  for (let i = idx - 1; i >= 0; i--) if (vals.includes(EFFORT_RANK[i])) return EFFORT_RANK[i];
  for (let i = idx + 1; i < EFFORT_RANK.length; i++) if (vals.includes(EFFORT_RANK[i])) return EFFORT_RANK[i];
  return '';
}

export function pickMode(permissionMode, available = [], guard = false) {
  const ids = available.map((m) => (typeof m === 'string' ? m : m.id));
  if (!ids.length) return '';
  const find = (...needles) => {
    for (const n of needles) {
      const hit = ids.find((id) => id === n || id.endsWith('#' + n));
      if (hit) return hit;
    }
    return '';
  };
  switch (permissionMode) {
    case 'plan':
      return find('plan');
    case 'acceptEdits':
      return find('accept-edits', 'acceptEdits', 'agent');
    case 'auto':
      return find('auto', 'agent');
    case 'bypassPermissions':
      return (guard && find('default', 'agent')) || find('autopilot', 'bypassPermissions', 'auto', 'agent');
    default:
      return find('default', 'agent');
  }
}

const toPromptBlocks = (content) =>
  (typeof content === 'string' ? [{ type: 'text', text: content }] : content).map((b) =>
    b.type === 'image' ? { type: 'image', mimeType: b.source.media_type, data: b.source.data } : { type: 'text', text: b.text || '' },
  );

export async function acpAccount(core, login, env, signal, { onDevice, modelList = false } = {}) {
  const bin = findAcp(core, env);
  if (!bin) throw new Error(missingAcp(core));
  const spec = ACP_CORES[core];
  if (login) {
    await new Promise((resolve, reject) => {
      const device = core === 'copilot' && onDevice;
      const child = spawn(bin, device ? ['login', '--device-code'] : spec.loginArgs || ['login'], {
        cwd: os.homedir(),
        env,
        signal,
        stdio: device ? ['ignore', 'pipe', 'pipe'] : 'ignore',
      });
      if (device) {
        let screen = '';
        const consume = (chunk) => {
          screen = (screen + chunk.toString()).slice(-4096);
          const match = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(screen);
          if (match && screen.includes('github.com/login/device')) {
            onDevice({ verificationUrl: 'https://github.com/login/device', userCode: match[1] });
          }
        };
        child.stdout.on('data', consume);
        child.stderr.on('data', consume);
      }
      child.once('error', reject);
      child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${spec.label} login did not complete.`))));
    });
    return;
  }
  const proc = spawn(bin, spec.args, { cwd: os.homedir(), env, signal, stdio: ['pipe', 'pipe', 'ignore'] });
  const rl = readline.createInterface({ input: proc.stdout });
  const send = (id, method, params) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  try {
    return await new Promise((resolve, reject) => {
      const fail = (e) => reject(e || new Error('Failed to check ACP account status.'));
      proc.stdin.on('error', fail);
      proc.once('error', fail);
      proc.once('exit', () => fail());
      rl.on('line', (line) => {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (m.id === 1) {
          if (m.error) return fail(new Error(m.error.message));
          send(2, 'session/new', { cwd: os.homedir(), mcpServers: [] });
        } else if (m.id === 2) {
          if (m.error) {
            if (/auth|login|unauthor|credential|sign ?in/i.test(m.error.message || '')) return resolve({ signedIn: false, label: '' });
            return fail(new Error(m.error.message));
          }
          if (m.result?.sessionId) send(3, 'session/close', { sessionId: m.result.sessionId });
          if (modelList) {
            const config = m.result?.configOptions?.find((c) => c.id === 'model' || c.category === 'model');
            const options = (config?.options || []).flatMap((o) => o.options || [o]);
            const models = [
              ...(m.result?.models?.availableModels || []).map((o) => ({ id: o.modelId, label: o.name })),
              ...options.map((o) => ({ id: o.value, label: o.name })),
            ];
            return resolve({ models });
          }
          resolve({ signedIn: true, label: spec.label });
        }
      });
      send(1, 'initialize', { protocolVersion: 1, clientInfo: { name: 'acp-quota-shield', version: '1.0.0' } });
    });
  } finally {
    rl.close();
    proc.kill();
  }
}

const counters = [
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cachedReadTokens',
  'cacheReadInputTokens',
  'cachedWriteTokens',
  'cacheWriteInputTokens',
  'cacheCreationInputTokens',
  'thoughtTokens',
  'reasoningTokens',
];

/**
 * Normalize divergent ACP usage schemas (inclusive vs separate cache accounting).
 */
export function normalizeAcpUsage(usage) {
  const raw = {};
  for (const key of counters) {
    if (usage && Object.hasOwn(usage, key)) raw[key] = typeof usage[key] === 'number' ? usage[key] : null;
  }
  const unknown = { mode: 'unknown', raw };
  if (Object.values(raw).some((n) => !Number.isSafeInteger(n) || n < 0)) return unknown;
  const { inputTokens: input, outputTokens: outTok, totalTokens: total } = raw;
  if (input === undefined || outTok === undefined) return unknown;
  const alias = (...keys) => {
    const values = keys.filter((k) => Object.hasOwn(raw, k)).map((k) => raw[k]);
    return new Set(values).size > 1 ? NaN : values[0] ?? 0;
  };
  const cacheRead = alias('cachedReadTokens', 'cacheReadInputTokens');
  const cacheWrite = alias('cachedWriteTokens', 'cacheWriteInputTokens', 'cacheCreationInputTokens');
  const cache = cacheRead + cacheWrite;
  const base = input + outTok;
  if (!Number.isSafeInteger(cache) || !Number.isSafeInteger(base)) return unknown;
  const record = { raw, inTok: input, outTok, cacheRead, cacheWrite };
  if (!cache && (total === undefined || total === base)) return { ...record, mode: 'plain' };
  if (total === base && input >= cache) return { ...record, mode: 'inclusive', inTok: input - cache };
  if (total === base + cache) return { ...record, mode: 'separate' };
  return unknown;
}

export function acpFileHint({ shellDenied, readCompleted }) {
  return shellDenied === true && readCompleted === true
    ? 'Shell permission was denied. Respect that decision. For permitted file inspection only, use the available file reader within the approved scope. If blocked, stop and report the limitation.'
    : '';
}

export function acpQuery({ prompt, options: o = {} }) {
  const core = o.core || 'copilot';
  const spec = ACP_CORES[core] || { label: o.acp?.name || core, args: o.acp?.args || ['acp'] };
  const label = spec.label;
  const tools = o.tools || o.teamTools || [];
  const toolNames = tools.map((t) => t.name);
  const serverName = o.mcpServerName || 'bridge';

  const out = [];
  let wake = null;
  let over = false;
  let failure = null;
  let child = null;
  let mcpSrv = null;

  const emit = (m) => {
    if (over) return;
    out.push(m);
    wake?.();
  };

  let seq = 0;
  const waits = new Map();
  const asks = new Map();

  const end = (err) => {
    if (over) return;
    over = true;
    failure = err || null;
    for (const w of waits.values()) w.rej(err || new Error(`${label} closed.`));
    waits.clear();
    for (const a of asks.values()) a.abort();
    asks.clear();
    try {
      mcpSrv?.close?.();
    } catch {}
    try {
      child?.kill();
    } catch {}
    const c = child;
    if (c) setTimeout(() => c.exitCode === null && c.signalCode === null && c.kill('SIGKILL'), 2000).unref();
    wake?.();
  };

  const write = (m) => {
    if (!over && child?.stdin?.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  };

  const call = (method, params, ms = RPC_MS) =>
    new Promise((res, rej) => {
      if (over) return rej(new Error(`${label} closed.`));
      const id = ++seq;
      const t = setTimeout(() => {
        waits.delete(id);
        rej(new Error(`${label} RPC timed out (${method})`));
      }, ms);
      waits.set(id, {
        res: (v) => {
          clearTimeout(t);
          res(v);
        },
        rej: (e) => {
          clearTimeout(t);
          rej(e);
        },
      });
      write({ id, method, params });
    });

  let sessionId = '';
  let cur = null;
  let loading = false;
  let guardedMode = false;
  let instructed = !!o.resume || core === 'antigravity';
  let inputDone = false;
  const queue = [];
  let nextHint = '';
  const toolsSeen = new Map();
  let pumping = false;

  const life = (uuid, st) => emit({ type: 'command_lifecycle', command_uuid: uuid, state: st });
  const state = (s) => emit({ type: 'system', subtype: 'session_state_changed', state: s });
  const stream = (event) => emit({ type: 'stream_event', parent_tool_use_id: null, event });

  const formatError = (msg) => {
    const s = String(msg || '');
    if (/auth|login|unauthor|sign ?in/i.test(s)) return `${label} is not signed in. Authenticate the CLI and retry.\n${s}`;
    return s || `${label} turn failed.`;
  };

  function applyQuotaShield(tool, text) {
    if (!text) return text;
    if (typeof o.slimApply === 'function') {
      try {
        const s = o.slimApply(tool.name, tool.input, text);
        if (typeof s === 'string') return s;
        if (typeof s?.output === 'string') return s.output;
      } catch {}
    } else if (o.slimmer && (tool.name === 'Bash' || tool.name.startsWith('mcp__'))) {
      try {
        const isMcp = tool.name.startsWith('mcp__');
        const res = o.slimmer.apply(
          {
            tool_name: tool.name,
            tool_input: tool.input,
            tool_response: isMcp ? [{ type: 'text', text }] : text,
            session_id: sessionId || core,
          },
          { botId: o.sessionTag || sessionId || core, strong: o.strongShield !== false },
        );
        if (res) return isMcp ? res.output.map((b) => b.text).join('\n') : String(res.output);
      } catch {}
    }
    return text;
  }

  function emitResult(t, extra, usage) {
    const parts = [...(t.previousUsage || []), normalizeAcpUsage(usage)];
    const totals = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: null };
    for (const part of parts) {
      if (part.mode === 'unknown') continue;
      totals.inputTokens += part.inTok;
      totals.outputTokens += part.outTok;
      totals.cacheReadInputTokens += part.cacheRead;
      totals.cacheCreationInputTokens += part.cacheWrite;
    }
    emit({
      type: 'result',
      session_id: sessionId,
      user_message_uuids: [...t.uuids],
      total_cost_usd: null,
      cost_kind: 'unknown',
      duration_ms: Date.now() - t.startedAt,
      num_turns: t.calls || 1,
      ...(usage ? { acpUsage: usage } : {}),
      usage_per_turn: true,
      acpMeter: { parts, incomplete: parts.some((p) => p.mode === 'unknown') },
      modelUsage: { [o.model || core]: totals },
      ...extra,
    });
  }

  async function onRequest(id, method, p) {
    if (method !== 'session/request_permission') throw new Error(`Unsupported ACP request: ${method}`);
    const requestedTurn = cur;
    const opts = p?.options || [];
    const pickOpt = (kinds) => opts.find((x) => kinds.includes(x.kind))?.optionId || '';
    const allowOnceId = pickOpt(['allow_once']);
    const allowUserId = allowOnceId || pickOpt(['allow_always']);
    const denyId = pickOpt(['reject_once', 'reject_always']);
    const tc = p?.toolCall || {};
    const prev = toolsSeen.get(tc.toolCallId) || {};
    const merged = { ...prev, ...tc, rawInput: tc.rawInput ?? prev.rawInput, locations: tc.locations ?? prev.locations };
    if (tc.toolCallId) toolsSeen.set(tc.toolCallId, merged);

    // Strictly verify registered bridge MCP tools by structured server + schema before auto-allowing.
    const structuredServer = String(merged.mcpServer || merged.serverName || merged.server || '').toLowerCase();
    const structuredTool = String(merged.toolName || merged.name || '');
    const isSafeMetaKind = !merged.kind || merged.kind === 'other';
    const rawIn = merged.rawInput && typeof merged.rawInput === 'object' ? merged.rawInput : null;
    const hasExecOrFileArgs = Boolean(
      (merged.locations && merged.locations.length) ||
        (rawIn && ('command' in rawIn || 'cmd' in rawIn || 'fileName' in rawIn || 'file_path' in rawIn || 'diff' in rawIn || 'patch' in rawIn)),
    );
    const normalizedTool = structuredTool.replace(/^(?:mcp__)?(?:bridge|team)__/, '');
    const exactBridgeTool =
      (structuredServer === serverName || structuredServer === 'team') && normalizedTool && toolNames.includes(normalizedTool)
        ? normalizedTool
        : '';
    const verifiedByBridge = Boolean(
      exactBridgeTool &&
        mcpSrv &&
        typeof mcpSrv.hasTool === 'function' &&
        mcpSrv.hasTool(exactBridgeTool) &&
        typeof mcpSrv.validateToolCall === 'function' &&
        mcpSrv.validateToolCall(exactBridgeTool, merged.rawInput),
    );
    if (verifiedByBridge && allowOnceId && isSafeMetaKind && !hasExecOrFileArgs) {
      return { outcome: { outcome: 'selected', optionId: allowOnceId } };
    }

    const mapped = toolOf(merged, toolNames);
    let risk = null;
    if (o.permissionMode === 'bypassPermissions' && guardedMode && allowOnceId) {
      try {
        risk = (await o.guard(mapped?.name || merged.title || 'Tool', mapped?.input || merged.rawInput || {})) || null;
      } catch {}
      if (risk?.level !== 'red') return { outcome: { outcome: 'selected', optionId: allowOnceId } };
    }
    if (o.permissionMode === 'acceptEdits' && merged.kind === 'edit' && allowOnceId) {
      const files = [...(merged.locations || []).map((l) => l?.path), merged.rawInput?.fileName, merged.rawInput?.file_path].filter(Boolean);
      if (files.length && (await Promise.all(files.map((f) => inside(o.cwd || process.cwd(), f)))).every(Boolean)) {
        return { outcome: { outcome: 'selected', optionId: allowOnceId } };
      }
    }
    if (typeof o.canUseTool !== 'function') {
      return { outcome: denyId ? { outcome: 'selected', optionId: denyId } : { outcome: 'cancelled' } };
    }
    const ac = new AbortController();
    asks.set(id, ac);
    try {
      const r = await o.canUseTool(mapped?.name || merged.title || 'Tool', mapped?.input || {}, {
        signal: ac.signal,
        suppressAlwaysAllowRule: true,
        decisionReason: merged.title || '',
        ...(risk ? { risk } : {}),
      });
      if (o.fileHints === true && cur && requestedTurn === cur && p.sessionId === sessionId && !ac.signal.aborted && r?.behavior === 'deny' && merged.kind === 'execute' && mapped?.name === 'Bash') {
        cur.shellDenied = true;
      }
      const chosen = r?.behavior === 'allow' ? allowUserId : denyId;
      return { outcome: chosen ? { outcome: 'selected', optionId: chosen } : { outcome: 'cancelled' } };
    } finally {
      asks.delete(id);
    }
  }

  function onUpdate(u, sourceSession) {
    if (loading || !u) return;
    const kind = u.sessionUpdate || u.type;
    if (kind === 'agent_message_chunk') {
      const text = u.content?.text ?? u.text ?? '';
      if (text && cur) {
        if (!cur.startedText) {
          cur.startedText = true;
          stream({ type: 'content_block_start', content_block: { type: 'text' } });
        }
        cur.text += text;
        stream({ type: 'content_block_delta', delta: { type: 'text_delta', text } });
      }
    } else if (kind === 'agent_thought_chunk') {
      stream({ type: 'content_block_start', content_block: { type: 'thinking' } });
    } else if (kind === 'tool_call') {
      if (o.fileHints === true && cur && sourceSession === sessionId && u.kind === 'read' && u.toolCallId) {
        (cur.readIds ??= new Set()).add(u.toolCallId);
      }
      toolsSeen.set(u.toolCallId, u);
      const t = toolOf(u, toolNames);
      if (t) {
        emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: u.toolCallId, ...t }] } });
      }
    } else if (kind === 'tool_call_update') {
      const prev = toolsSeen.get(u.toolCallId);
      const merged = prev ? { ...prev, ...u, rawInput: u.rawInput ?? prev.rawInput, locations: u.locations ?? prev.locations } : u;
      if (u.status === 'completed' || u.status === 'failed' || u.status === 'cancelled') {
        if (cur?.readIds?.delete(u.toolCallId) && sourceSession === sessionId && prev?.kind === 'read' && merged.kind === 'read') {
          const file = merged.rawInput?.file_path || merged.rawInput?.fileName || merged.rawInput?.path;
          const located = Array.isArray(merged.locations) && merged.locations.some((loc) => typeof loc?.path === 'string' && loc.path);
          cur.readCompleted =
            !merged.serverName &&
            !merged.mcpServer &&
            !merged.server &&
            (located || !!(typeof file === 'string' && file)) &&
            u.status === 'completed' &&
            !resultOf(u).bad;
        }
        toolsSeen.delete(u.toolCallId);
        const t = toolOf(merged, toolNames);
        if (t) {
          if (!prev) emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: u.toolCallId, ...t }] } });
          const r = resultOf(u);
          r.text = applyQuotaShield(t, r.text);
          emit({
            type: 'user',
            parent_tool_use_id: null,
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: u.toolCallId, content: r.text, is_error: r.bad, acpInput: t.input }] },
          });
        }
      } else {
        toolsSeen.set(u.toolCallId, merged);
      }
    }
  }

  function onLine(line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.method && m.id !== undefined) {
      onRequest(m.id, m.method, m.params).then(
        (result) => write({ id: m.id, result }),
        (e) => write({ id: m.id, error: { code: -32000, message: e?.message || String(e) } }),
      );
    } else if (m.method === 'session/update') {
      onUpdate(m.params?.update || m.params, m.params?.sessionId);
    } else if (m.id !== undefined) {
      const w = waits.get(m.id);
      waits.delete(m.id);
      if (m.error) w?.rej(new Error(m.error.message || JSON.stringify(m.error)));
      else w?.res(m.result);
    }
  }

  async function runPrompt(t, blocks) {
    t.calls = (t.calls || 0) + 1;
    return call('session/prompt', { sessionId, prompt: blocks }, 900_000);
  }

  async function pump() {
    if (pumping || !sessionId) return;
    pumping = true;
    try {
      while (queue.length && !over) {
        if (cur) {
          const next = queue[0];
          if (!cur.stopping && !cur.steering && next.client_composed) {
            cur.steering = queue.shift();
            write({ method: 'session/cancel', params: { sessionId } });
          }
          return;
        }
        const msg = queue.shift();
        const t = (cur = { uuids: [msg.uuid], text: '', startedText: false, startedAt: Date.now(), calls: 0, stopping: false, steering: null });
        state('running');
        life(msg.uuid, 'started');
        emit({ type: 'system', subtype: 'init', model: o.model || core, session_id: sessionId });
        if (!msg.client_composed) {
          emitResult(t, { subtype: 'error_during_execution', is_error: true, errors: [`This command is not supported on ${label} runtime.`] });
          for (const u of t.uuids) life(u, 'completed');
          cur = null;
          if (!queue.length) state('idle');
          continue;
        }
        try {
          let blocks = toPromptBlocks(msg.message.content);
          if (!instructed && o.instructions) {
            instructed = true;
            blocks = [
              { type: 'text', text: `<bridge-instructions>\n${o.instructions}\n</bridge-instructions>\n\n` + (blocks[0]?.type === 'text' ? blocks[0].text : '') },
              ...blocks.slice(blocks[0]?.type === 'text' ? 1 : 0),
            ];
          }
          if (nextHint) blocks.unshift({ type: 'text', text: nextHint + '\n' });
          nextHint = '';
          let r = await runPrompt(t, blocks);
          while (t.steering && !t.stopping && !over) {
            (t.previousUsage ??= []).push(normalizeAcpUsage(r?.usage));
            t.shellDenied = t.readCompleted = false;
            t.readIds?.clear();
            const stMsg = t.steering;
            t.steering = null;
            t.uuids.push(stMsg.uuid);
            life(stMsg.uuid, 'started');
            t.text = '';
            t.startedText = false;
            const sb = toPromptBlocks(stMsg.message.content);
            const prefix = '[A new message arrived while you were working — stop the previous step and respond to this immediately]\n';
            const nextBlocks = sb[0]?.type === 'text' ? [{ type: 'text', text: prefix + sb[0].text }, ...sb.slice(1)] : [{ type: 'text', text: prefix }, ...sb];
            r = await runPrompt(t, nextBlocks);
          }
          if (t.stopping || r?.stopReason === 'cancelled') {
            emitResult(t, { subtype: 'error_during_execution', is_error: true, errors: ['interrupted'] }, r?.usage);
          } else {
            if (t.text.trim()) emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: t.text }] } });
            emitResult(t, { subtype: 'success', is_error: false, result: t.text }, r?.usage);
          }
        } catch (e) {
          emitResult(t, { subtype: 'error_during_execution', is_error: true, errors: [formatError(e?.message || e)] });
        } finally {
          for (const u of t.uuids) life(u, t.stopping ? 'cancelled' : 'completed');
          cur = null;
          if (o.fileHints === true && !t.stopping) nextHint = acpFileHint(t);
          toolsSeen.clear();
          for (const a of asks.values()) a.abort();
          asks.clear();
          if (!queue.length) state('idle');
          if (inputDone && !queue.length) end();
        }
      }
    } finally {
      pumping = false;
    }
  }

  async function configureSession(res) {
    const modelId = o.upstreamModel !== undefined ? String(o.upstreamModel || '').trim() : acpModelId(core, o.model);
    const configs = res?.configOptions || [];
    const modelOpt = configs.find((c) => c.id === 'model');
    if (modelId) {
      const attempts =
        core === 'copilot'
          ? [
              () => call('session/set_model', { sessionId, modelId }),
              () => call('session/set_config_option', { sessionId, configId: 'model', value: modelId }),
            ]
          : modelOpt
            ? [
                () => call('session/set_config_option', { sessionId, configId: 'model', value: modelId }),
                () => call('session/set_model', { sessionId, modelId }),
              ]
            : [
                () => call('session/set_model', { sessionId, modelId }),
                () => call('session/set_config_option', { sessionId, configId: 'model', value: modelId }),
              ];
      let applied = false;
      let lastErr = null;
      for (const fn of attempts) {
        try {
          await fn();
          applied = true;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!applied) {
        throw new Error(`${label} could not apply model "${modelId}": ${lastErr?.message || lastErr}`);
      }
    }
    if (o.effort) {
      const effOpt = configs.find((c) => c.id === 'reasoning_effort' || c.id === 'thought_level');
      if (effOpt) {
        const val = pickEffort(o.effort, effOpt.options);
        if (val) await call('session/set_config_option', { sessionId, configId: effOpt.id, value: val }).catch(() => {});
      }
    }
    const modeId = pickMode(o.permissionMode, res?.modes?.availableModes, !!o.guard);
    if (o.permissionMode === 'bypassPermissions') {
      guardedMode = !!o.guard && !/autopilot|bypass|(^|#)auto$/.test(modeId || '');
      o.onUnguarded?.(!guardedMode);
    }
    if (modeId && modeId !== res?.modes?.currentModeId) {
      try {
        await call('session/set_mode', { sessionId, modeId });
      } catch (e) {
        if (o.permissionMode === 'plan' || o.permissionMode === 'default') {
          throw new Error(`${label} failed to enable safe permission mode (${o.permissionMode}): ${e?.message || e}`);
        }
      }
    } else if (o.permissionMode === 'plan' && !modeId) {
      throw new Error(`${label} does not advertise or support read-only (plan) mode.`);
    }
  }

  async function boot() {
    const bin = o.bin || o.acp?.command || findAcp(core, o.env || process.env);
    if (!bin) throw new Error(missingAcp(core));
    mcpSrv = await bridgeMcpServer(tools, { serverName });
    if (over) return;
    const cwd = o.cwd || process.cwd();
    const args = o.acp?.args || spec.args || [];
    const env = { ...(o.env || process.env), ...(o.acp?.env || {}) };
    child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.on('error', (e) => end(e));
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => o.stderr?.(d));
    child.on('exit', (code, sig) => end(inputDone && !cur ? null : new Error(`${label} exited (${sig || code})`)));
    readline.createInterface({ input: child.stdout }).on('line', onLine);

    const init = await call('initialize', { protocolVersion: 1, clientInfo: { name: 'acp-quota-shield', version: '1.0.0' }, clientCapabilities: {} });
    const caps = init?.agentCapabilities || {};
    const mcpServer = caps.mcpCapabilities?.http ? { type: 'http', name: serverName, url: mcpSrv.url } : stdioBridgeServer(mcpSrv.url, { name: serverName });
    const meta = core === 'antigravity' && o.instructions ? { _meta: { antigravity: { systemPrompt: { append: o.instructions } } } } : {};

    let res;
    if (o.resume) {
      const method = caps.sessionCapabilities?.resume ? 'session/resume' : 'session/load';
      loading = method === 'session/load';
      try {
        res = await call(method, { sessionId: o.resume, cwd, mcpServers: [mcpServer], ...meta });
        sessionId = o.resume;
      } catch (e) {
        loading = false;
        if (!/not found|no session|unknown session|invalid session/i.test(e.message)) throw new Error(formatError(e.message));
        emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [`No conversation found: ${e.message}`], num_turns: 0, modelUsage: {} });
        return end();
      }
      loading = false;
    } else {
      try {
        res = await call('session/new', { cwd, mcpServers: [mcpServer], ...meta });
        sessionId = res.sessionId || res.id;
      } catch (e) {
        throw new Error(formatError(e.message));
      }
    }
    await configureSession(res);
    pump();
  }

  (async () => {
    for await (const msg of prompt) {
      if (cur && !cur.stopping && !cur.steering && msg.client_composed && sessionId) {
        cur.steering = msg;
        life(msg.uuid, 'queued');
        write({ method: 'session/cancel', params: { sessionId } });
        continue;
      }
      queue.push(msg);
      life(msg.uuid, 'queued');
      pump();
    }
    inputDone = true;
    if (!cur && !queue.length) end();
  })().catch(end);
  o.abortController?.signal.addEventListener('abort', () => end(), { once: true });
  boot().catch(end);

  const gen = (async function* () {
    try {
      for (;;) {
        while (out.length) yield out.shift();
        if (over) {
          if (failure) throw failure;
          return;
        }
        await new Promise((r) => (wake = r));
      }
    } finally {
      end();
    }
  })();

  return {
    [Symbol.asyncIterator]: () => gen,
    async interrupt({ cancelQueued } = {}) {
      if (cancelQueued) for (const m of queue.splice(0)) life(m.uuid, 'cancelled');
      const t = cur;
      if (!t) {
        state('idle');
        return;
      }
      t.stopping = true;
      if (sessionId) write({ method: 'session/cancel', params: { sessionId } });
    },
    close: () => end(),
  };
}
