// OpenAI Codex `codex app-server` JSON-RPC bridge.
// Translates line-delimited JSON-RPC events from `codex app-server` into a
// normalized async message stream compatible with multi-core orchestrators,
// with isolated multi-profile CODEX_HOME support, sandbox policy mapping,
// symlink-safe workspace edit checks, dynamic tools, and optional Quota Shield compression.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { findCli, missingCli } from './clis.mjs';
import { guarded } from './dirs.mjs';
import { toToolJsonSchema, validateToolArgs } from './schema.mjs';
import { webInput, webResult } from './codex-web.mjs';

const BRIDGE_TOOL_PREFIX = 'mcp__bridge__';
const CODEX_TOOL_PREFIX = 'bridge__';
const RPC_MS = 30_000;

export const validCodexProfile = (n) => Number.isInteger(n) && n >= 1 && n <= 5;

export function codexHome(profile = 1, { baseDir } = {}) {
  if (!validCodexProfile(profile)) throw new Error('Codex profile must be an integer between 1 and 5.');
  const base = baseDir || process.env.CODEX_BRIDGE_HOME || path.join(os.homedir(), '.codex-bridge');
  return profile === 1 ? base : path.join(base, 'profiles', String(profile));
}

const LOGIN_HINT = 'Codex CLI is not authenticated. Run `codex login` (or configure an API key with byok: true) and retry.';

export const findCodex = (env = process.env) => findCli('codex', env);
export const CODEX_MISSING = missingCli('codex');

/**
 * Build a clean environment for `codex app-server` that isolates CODEX_HOME
 * and strips ambient provider variables unless BYOK is explicitly enabled.
 */
export function codexEnv(base, bin, home, { byok = false } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(base || {})) {
    if (v === undefined) continue;
    if (/^(CODEX_|CLAUDE_AGENT_SDK_)/.test(k)) continue;
    if (/^OPENAI_/.test(k) && !(byok && (k === 'OPENAI_API_KEY' || k === 'OPENAI_BASE_URL'))) continue;
    env[k] = v;
  }
  env.CODEX_HOME = home;
  env.PATH = [env.PATH, bin ? path.dirname(bin) : ''].filter(Boolean).join(path.delimiter);
  return env;
}

/**
 * Map a unified permission mode to Codex approvalPolicy and sandboxPolicy.
 */
export function codexPolicy(mode, roots = []) {
  const write = {
    type: 'workspaceWrite',
    writableRoots: roots,
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
  const read = { type: 'readOnly', networkAccess: false };
  switch (mode) {
    case 'bypassPermissions':
      // Keep approvalPolicy = 'untrusted' so the host guard can still intercept destructive commands.
      return { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'dangerFullAccess' } };
    case 'auto':
      return { approvalPolicy: 'on-request', sandboxPolicy: write };
    case 'plan':
      return { approvalPolicy: 'never', sandboxPolicy: read };
    default:
      return { approvalPolicy: 'untrusted', sandboxPolicy: read };
  }
}

export const toolSpecs = (tools, { prefix = CODEX_TOOL_PREFIX } = {}) =>
  (tools || []).map((t) => ({
    type: 'function',
    name: prefix + t.name,
    description: t.description || '',
    inputSchema: toToolJsonSchema(t.inputSchema),
  }));

export async function callTool(tools, name, args) {
  const bare = String(name || '').replace(/^(?:mcp__)?(?:bridge|team)__/, '');
  const t = (tools || []).find((x) => x.name === bare);
  const textErr = (s) => ({ contentItems: [{ type: 'inputText', text: s }], success: false });
  if (!t) return textErr(`Unknown tool "${name}"`);
  const checked = validateToolArgs(t.inputSchema, args ?? {});
  if (!checked.ok) return textErr(`Invalid tool arguments: ${checked.error}`);
  try {
    const r = await t.handler(checked.data, {});
    return {
      contentItems: (r?.content || []).map((c) =>
        c.type === 'image'
          ? { type: 'inputImage', imageUrl: `data:${c.mimeType};base64,${c.data}` }
          : { type: 'inputText', text: String(c.text ?? '') },
      ),
      success: !r?.isError,
    };
  } catch (e) {
    return textErr(e?.message || String(e));
  }
}

const toInput = (content) =>
  (typeof content === 'string' ? [{ type: 'text', text: content }] : content).map((b) =>
    b.type === 'image'
      ? { type: 'image', url: `data:${b.source.media_type};base64,${b.source.data}` }
      : { type: 'text', text: b.text || '', text_elements: [] },
  );

function errorText(err) {
  const code = typeof err?.codexErrorInfo === 'string' ? err.codexErrorInfo : '';
  const hint = {
    usageLimitExceeded: 'Codex usage limit exceeded for this account.',
    rateLimitExceeded: 'Codex is rate-limited. Retry shortly.',
    serverOverloaded: 'Codex servers are temporarily overloaded. Retry shortly.',
    modelNotFound: 'Selected Codex model is unavailable for this account.',
    unauthorized: LOGIN_HINT,
  }[code];
  return [hint, err?.message].filter(Boolean).join('\n') || 'Codex turn failed.';
}

function toolOf(item, started) {
  switch (item.type) {
    case 'commandExecution':
      return { name: 'Bash', input: { command: item.command } };
    case 'fileChange':
      return {
        name: 'Edit',
        input: {
          file_path: (item.changes || []).map((c) => c.path).join(', '),
          diff: (item.changes || []).map((c) => c.diff).join('\n'),
        },
      };
    case 'dynamicToolCall':
      return { name: BRIDGE_TOOL_PREFIX + String(item.tool || '').replace(/^(?:mcp__)?(?:bridge|team)__/, ''), input: item.arguments || {} };
    case 'mcpToolCall':
      return { name: `mcp__${item.server}__${item.tool}`, input: item.arguments || {} };
    case 'webSearch':
      return { name: 'WebSearch', input: webInput(item, started) };
    default:
      return null;
  }
}

function resultOf(item) {
  if (item.type === 'webSearch') return webResult(item);
  if (item.type === 'commandExecution') return { text: item.aggregatedOutput || '', bad: item.status !== 'completed' || (item.exitCode ?? 0) !== 0 };
  if (item.type === 'dynamicToolCall') return { text: (item.contentItems || []).map((c) => c.text || `[${c.type}]`).join('\n'), bad: item.success === false };
  if (item.type === 'mcpToolCall') return { text: item.error?.message || JSON.stringify(item.result?.content ?? ''), bad: !!item.error };
  return { text: item.status || '', bad: item.status === 'failed' || item.status === 'declined' };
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
        // Broken symlinks throw ENOENT on realpath; check lstat so they cannot escape root.
        if (e?.code !== 'ENOENT' || (await guarded(p, () => fs.promises.lstat(p), { ms: 4000 }).then(() => true, () => false))) return false;
        if (path.dirname(p) === p) return false;
        p = path.dirname(p);
      }
    }
  } catch {
    return false;
  }
}

/**
 * Start a streaming `codex app-server` session.
 * Returns an async iterable with `.interrupt({ cancelQueued })` and `.close()`.
 */
export function codexQuery({ prompt, options: o = {} }) {
  const home = o.home || codexHome(o.profile || 1);
  const tools = o.tools || o.teamTools || [];
  const out = [];
  let wake = null;
  let over = false;
  let failure = null;
  let child = null;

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
    for (const w of waits.values()) w.rej(err || new Error('Codex process closed.'));
    waits.clear();
    for (const a of asks.values()) a.abort();
    asks.clear();
    try {
      child?.kill();
    } catch {}
    const c = child;
    if (c) setTimeout(() => c.exitCode === null && c.signalCode === null && c.kill('SIGKILL'), 2000).unref();
    wake?.();
  };

  const write = (m) => {
    if (!over && child?.stdin.writable) child.stdin.write(JSON.stringify(m) + '\n');
  };

  const call = (method, params, { ms = RPC_MS, onReply } = {}) =>
    new Promise((res, rej) => {
      if (over) return rej(new Error('Codex process closed.'));
      const id = ++seq;
      const t = setTimeout(() => {
        waits.delete(id);
        rej(new Error(`Codex RPC timed out (${method})`));
      }, ms);
      const done = (f) => (v) => {
        clearTimeout(t);
        f(v);
      };
      waits.set(id, { res: done(res), rej: done(rej), onReply });
      write({ id, method, params });
    });

  let threadId = '';
  let cur = null;
  let usage = null;
  let inputDone = false;
  const queue = [];
  const items = new Map();
  const completedWeb = new Set();
  let pumping = false;
  let runtimeModel = o.upstreamModel || o.model;
  const displayModel = o.displayModel || o.model;
  const hasAlias = Boolean(o.displayModel && o.displayModel !== (o.upstreamModel || o.model));

  const captureConfirmedModel = (resp) => {
    const m =
      (typeof resp?.model === 'string' && resp.model.trim()) ||
      (typeof resp?.thread?.model === 'string' && resp.thread.model.trim()) ||
      (typeof resp?.thread?.modelName === 'string' && resp.thread.modelName.trim()) ||
      (typeof resp?.turn?.model === 'string' && resp.turn.model.trim()) ||
      (typeof resp?.config?.model === 'string' && resp.config.model.trim()) ||
      '';
    if (m) runtimeModel = m;
  };

  const life = (uuid, st) => emit({ type: 'command_lifecycle', command_uuid: uuid, state: st });
  const state = (s) => emit({ type: 'system', subtype: 'session_state_changed', state: s });
  const stream = (event) => emit({ type: 'stream_event', parent_tool_use_id: null, event });

  const result = (t, extra) => {
    const u = usage || {};
    const cached = u.cachedInputTokens || 0;
    const wrote = u.cacheWriteInputTokens || 0;
    const reportModel = hasAlias ? displayModel : runtimeModel || o.model;
    emit({
      type: 'result',
      session_id: threadId,
      user_message_uuids: [...t.uuids],
      total_cost_usd: null,
      cost_kind: o.byok ? 'unknown' : 'subscription',
      duration_ms: Date.now() - t.startedAt,
      num_turns: t.calls,
      modelUsage: usage
        ? {
            [reportModel]: {
              inputTokens: Math.max(0, (u.inputTokens || 0) - cached - wrote),
              outputTokens: u.outputTokens || 0,
              cacheReadInputTokens: cached,
              cacheCreationInputTokens: wrote,
              costUSD: null,
            },
          }
        : {},
      ...extra,
    });
  };

  const begin = (t, confirmation) => {
    if (cur !== t) return;
    if (confirmation?.turn?.id) t.id ||= confirmation.turn.id;
    captureConfirmedModel(confirmation);
    if (t.began && t.reportedModel === runtimeModel) return;
    t.began = true;
    t.reportedModel = runtimeModel;
    emit({
      type: 'system',
      subtype: 'init',
      model: hasAlias ? displayModel : runtimeModel,
      upstream_model: runtimeModel,
      session_id: threadId,
    });
  };

  const fail = (t, msg, extra = {}) => result(t, { subtype: 'error_during_execution', is_error: true, errors: [msg], ...extra });
  const policy = codexPolicy(o.permissionMode, o.additionalDirectories || []);

  async function pump() {
    if (pumping || !threadId) return;
    pumping = true;
    try {
      while (queue.length && !over) {
        const msg = queue[0];
        if (cur) {
          const t = cur;
          if (!t.id || t.stopping || !msg.client_composed) return;
          try {
            await call('turn/steer', { threadId, expectedTurnId: t.id, input: toInput(msg.message.content) });
          } catch {
            if (cur === t) return;
            continue;
          }
          const i = queue.indexOf(msg);
          if (i < 0) continue;
          queue.splice(i, 1);
          life(msg.uuid, 'started');
          if (cur === t) t.uuids.push(msg.uuid);
          else result({ uuids: [msg.uuid], startedAt: Date.now(), calls: 0 }, { subtype: 'success', is_error: false, result: '' });
          continue;
        }
        queue.shift();
        const t = (cur = { id: '', uuids: [msg.uuid], text: '', calls: 0, startedAt: Date.now(), stopping: false });
        state('running');
        life(msg.uuid, 'started');
        if (!msg.client_composed) {
          begin(t);
          fail(t, 'This command is not supported on Codex runtime.');
          finishTurn(t);
          continue;
        }
        try {
          const r = await call(
            'turn/start',
            { threadId, input: toInput(msg.message.content), model: runtimeModel, ...policy, ...(o.effort ? { effort: o.effort } : {}) },
            { onReply: (reply) => begin(t, reply) },
          );
          if (t.stopping) call('turn/interrupt', { threadId, turnId: r.turn.id }).catch(() => {});
        } catch (e) {
          if (cur === t) {
            fail(t, e.message);
            finishTurn(t);
          }
        }
      }
    } finally {
      pumping = false;
    }
  }

  function finishTurn(t) {
    if (cur !== t) return;
    for (const u of t.uuids) life(u, t.stopping ? 'cancelled' : 'completed');
    cur = null;
    items.clear();
    completedWeb.clear();
    for (const a of asks.values()) a.abort();
    asks.clear();
    if (!queue.length) state('idle');
    if (inputDone && !queue.length) end();
    else pump();
  }

  function applyQuotaShield(tool, text) {
    if (!text) return text;
    if (typeof o.slimApply === 'function') {
      try {
        const s = o.slimApply(tool.name, tool.input, text);
        if (typeof s === 'string') return s;
        if (typeof s?.output === 'string') return s.output;
      } catch {}
    } else if (o.slimmer) {
      try {
        const isMcp = tool.name.startsWith('mcp__');
        const res = o.slimmer.apply(
          {
            tool_name: tool.name,
            tool_input: tool.input,
            tool_response: isMcp ? [{ type: 'text', text }] : text,
            session_id: threadId || 'codex',
          },
          { botId: o.sessionTag || threadId || 'codex', strong: o.strongShield !== false },
        );
        if (res) return isMcp ? res.output.map((b) => b.text).join('\n') : String(res.output);
      } catch {}
    }
    return text;
  }

  function onEvent(method, p) {
    if (p?.threadId && threadId && p.threadId !== threadId) return;
    const t = cur;
    if (p?.item?.type === 'webSearch' && (!t || (p.turnId && t.id && p.turnId !== t.id) || completedWeb.has(p.item.id))) return;
    switch (method) {
      case 'thread/tokenUsage/updated':
        usage = p.tokenUsage.total;
        if (t) t.calls++;
        return;
      case 'error':
        if (t && p?.willRetry && (!t.id || !p.turnId || t.id === p.turnId)) {
          const busy = /overload|serverBusy/i.test([p.error?.codexErrorInfo, p.error?.message, p.error?.additionalDetails].join(' '));
          emit({ type: 'system', subtype: 'status', status: busy ? 'codex_busy' : 'codex_retry' });
        }
        return;
      case 'turn/started':
        if (t && (!t.id || t.id === p.turn.id)) {
          begin(t, p);
          pump();
        }
        return;
      case 'item/started': {
        const it = p.item;
        if (it.type === 'webSearch' && items.has(it.id)) return;
        items.set(it.id, it);
        if (it.type === 'agentMessage') stream({ type: 'content_block_start', content_block: { type: 'text' } });
        else if (it.type === 'reasoning') stream({ type: 'content_block_start', content_block: { type: 'thinking' } });
        else if (toolOf(it)) emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: it.id, ...toolOf(it) }] } });
        else if (it.type === 'contextCompaction') emit({ type: 'system', subtype: 'status', status: 'compacting' });
        return;
      }
      case 'item/agentMessage/delta':
        stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: p.delta } });
        return;
      case 'item/completed': {
        const it = p.item;
        const started = items.get(it.id);
        items.delete(it.id);
        const tool = toolOf(it, started);
        if (it.type === 'agentMessage') {
          if (t && it.text.trim()) t.text = it.text;
          emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: it.text }] } });
        } else if (it.type === 'contextCompaction') {
          emit({ type: 'system', subtype: 'compact_boundary', session_id: threadId, compact_metadata: { trigger: 'auto' } });
        } else if (tool) {
          const web = it.type === 'webSearch';
          if (web) completedWeb.add(it.id);
          if (!started) emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: it.id, ...tool }] } });
          const r = resultOf(it);
          if ((it.type === 'commandExecution' || it.type === 'mcpToolCall') && r.text) {
            r.text = applyQuotaShield(tool, r.text);
          }
          emit({
            type: 'user',
            parent_tool_use_id: null,
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: it.id,
                  content: r.text,
                  is_error: r.bad,
                  ...(it.type === 'commandExecution' && Number.isInteger(it.exitCode) ? { exitCode: it.exitCode, commandCwd: it.cwd } : {}),
                  ...(web && { codexInput: tool.input }),
                },
              ],
            },
          });
        }
        return;
      }
      case 'turn/completed': {
        if (!t || (t.id && p.turn.id !== t.id)) return;
        if (p.turn.status === 'completed') result(t, { subtype: 'success', is_error: false, result: t.text });
        else {
          const code = typeof p.turn.error?.codexErrorInfo === 'string' ? p.turn.error.codexErrorInfo : '';
          const limited = code === 'usageLimitExceeded' || code === 'rateLimitExceeded';
          fail(t, p.turn.status === 'interrupted' ? 'interrupted' : errorText(p.turn.error), limited ? { rate_limited: true } : {});
          if (code === 'usageLimitExceeded') {
            call('account/rateLimits/read', {}, { ms: 10_000 }).then(
              (r) =>
                emit({
                  type: 'rate_limit_event',
                  core: 'codex',
                  rate_limit_info: { snapshot: r?.rateLimitsByLimitId?.codex || r?.rateLimits || null, allowed: r?.ordinaryUsageAllowed ?? null },
                }),
              () => {},
            );
          }
        }
        if (p.turn.status === 'interrupted') t.stopping = true;
        finishTurn(t);
        return;
      }
      case 'account/rateLimits/updated':
        if (p?.rateLimits) emit({ type: 'rate_limit_event', core: 'codex', rate_limit_info: { snapshot: p.rateLimits, allowed: null } });
        return;
      case 'serverRequest/resolved':
        asks.get(p.requestId)?.abort();
        asks.delete(p.requestId);
        return;
    }
  }

  async function riskGate(name, input) {
    if (o.permissionMode !== 'bypassPermissions') return { ask: true };
    let risk = null;
    try {
      risk = (await o.guard?.(name, input)) || null;
    } catch {}
    return risk?.level === 'red' ? { ask: true, risk } : { ask: false };
  }

  async function permit(id, name, input, reason, risk) {
    if (typeof o.canUseTool !== 'function') return 'decline';
    const ac = new AbortController();
    asks.set(id, ac);
    const r = await o.canUseTool(name, input, {
      signal: ac.signal,
      suppressAlwaysAllowRule: true,
      decisionReason: reason || '',
      ...(risk ? { risk } : {}),
    });
    asks.delete(id);
    return r?.behavior === 'allow' ? 'accept' : 'decline';
  }

  async function onRequest(id, method, p) {
    const own = p?.threadId === threadId;
    switch (method) {
      case 'item/tool/call':
        return own ? callTool(tools, p.tool, p.arguments) : { contentItems: [{ type: 'inputText', text: 'Only the primary thread can invoke host bridge tools.' }], success: false };
      case 'item/commandExecution/requestApproval': {
        const net = p.networkApprovalContext;
        const command = p.command || (net ? `(network access: ${net.host || JSON.stringify(net)})` : '(Codex requested extra command permissions)');
        const more = p.additionalPermissions ? ` Additional permissions: ${JSON.stringify(p.additionalPermissions)}` : '';
        const input = { command, ...(p.cwd ? { cwd: p.cwd } : {}) };
        const g = await riskGate('Bash', input);
        if (!g.ask) return { decision: 'accept' };
        return { decision: await permit(id, 'Bash', input, `${p.reason || ''}${more}`.trim(), g.risk) };
      }
      case 'item/fileChange/requestApproval': {
        const changes = items.get(p.itemId)?.changes || [];
        const files = changes.flatMap((c) => [c.path, c.kind?.move_path].filter(Boolean));
        if (o.permissionMode === 'acceptEdits' && own && !p.grantRoot && files.length) {
          const ok = await Promise.all(files.map((f) => inside(o.cwd, f)));
          if (ok.every(Boolean)) return { decision: 'accept' };
        }
        const input = { file_path: files.join(', ') || p.grantRoot || '(unknown file)', diff: changes.map((c) => c.diff).join('\n') };
        const g = await riskGate('Edit', input);
        if (!g.ask) return { decision: 'accept' };
        return { decision: await permit(id, 'Edit', input, p.reason, g.risk) };
      }
      case 'item/permissions/requestApproval':
        return { permissions: {}, scope: 'turn' };
      case 'item/tool/requestUserInput':
        return { answers: {} };
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null };
      default:
        throw new Error(`Unsupported Codex server request: ${method}`);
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
        (r) => write({ id: m.id, result: r }),
        (e) => write({ id: m.id, error: { code: -32000, message: e?.message || String(e) } }),
      );
    } else if (m.method) {
      onEvent(m.method, m.params);
    } else {
      const w = waits.get(m.id);
      waits.delete(m.id);
      if (m.error) w?.rej(new Error(m.error.message || JSON.stringify(m.error)));
      else if (w) {
        w.onReply?.(m.result);
        w.res(m.result);
      }
    }
  }

  async function boot() {
    const bin = o.bin || findCodex(o.env || process.env);
    if (!bin) throw new Error(CODEX_MISSING);
    await fs.promises.mkdir(home, { recursive: true, mode: 0o700 });
    if (over) return;
    const cwd = o.cwd || process.cwd();
    const conf = [
      ...(o.provider || ['model_provider="openai"']),
      `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`,
      `project_doc_max_bytes=${o.projectDoc ? 32768 : 0}`,
      ...(o.autoCompactAt ? [`model_auto_compact_token_limit=${o.autoCompactAt}`] : []),
      ...(o.allowLoginShell === false ? ['allow_login_shell=false'] : []),
      ...(o.answerOnly ? ['features.shell_tool=false', 'web_search="disabled"', 'mcp_servers={}'] : []),
      'features.apps=false',
      'features.plugins=false',
      'features.multi_agent=false',
      'features.multi_agent_v2=false',
      'features.hooks=false',
    ];
    child = spawn(bin, ['app-server', ...conf.flatMap((c) => ['-c', c])], {
      cwd: home,
      env: codexEnv(o.env || process.env, bin, home, { byok: !!o.byok }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.on('error', (e) => end(e));
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => o.stderr?.(d));
    child.on('exit', (code, sig) => end(inputDone && !cur ? null : new Error(`Codex exited (${sig || code})`)));
    readline.createInterface({ input: child.stdout }).on('line', onLine);
    await call('initialize', { clientInfo: { name: 'acp-quota-shield', title: null, version: '1.0.0' }, capabilities: { experimentalApi: true } });
    write({ method: 'initialized' });
    const acc = await call('account/read', {});
    if (!acc.account && acc.requiresOpenaiAuth && !o.byok) throw new Error(LOGIN_HINT);

    const base = { model: runtimeModel, cwd, approvalPolicy: policy.approvalPolicy, sandbox: 'read-only', developerInstructions: o.instructions };
    if (o.resume) {
      try {
        const res = await call('thread/resume', { ...base, threadId: o.resume, excludeTurns: true });
        captureConfirmedModel(res);
        threadId = res.thread.id;
      } catch (e) {
        if (!/rollout|not found|no thread|invalid thread/i.test(e.message)) throw e;
        emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [`No conversation found: ${e.message}`], num_turns: 0, modelUsage: {} });
        return end();
      }
    } else {
      const res = await call('thread/start', { ...base, ...(o.answerOnly && { ephemeral: true }), dynamicTools: toolSpecs(tools) });
      captureConfirmedModel(res);
      threadId = res.thread.id;
    }

    if (o.history?.length) {
      try {
        await call('thread/inject_items', { threadId, items: o.history });
      } catch (e) {
        emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [`No conversation found: ${e.message}`], num_turns: 0, modelUsage: {} });
        return end();
      }
      if (o.resume) emit({ type: 'system', subtype: 'history_injected', session_id: threadId });
    }
    pump();
  }

  (async () => {
    for await (const msg of prompt) {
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
      if (t.id) await call('turn/interrupt', { threadId, turnId: t.id }, { ms: 2000 }).catch(() => {});
    },
    close: () => end(),
  };
}
