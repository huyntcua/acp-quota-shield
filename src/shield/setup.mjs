// Quota Shield — One-command hook setup (`init`) and diagnostics (`doctor`)
// for Claude Code, OpenAI Codex CLI, and Antigravity CLI (`agy`).
//
// Design invariants:
//   - Non-destructive merge: preserves all existing user settings and hooks.
//   - Idempotent install & clean uninstall: identifies only `acp-quota-shield` entries.
//   - Atomic writes (temp file + rename) and `--dry-run` preview support.
//   - Offline diagnostics in `doctor`: never invokes network or spends LLM quota.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Slimmer, SLIM_MATCHER } from './slim.mjs';
import { handlePreToolUse, shellQuote } from './pre-hook.mjs';
import { detectInstalledClis } from '../bridge/clis.mjs';

const DEFAULT_CLI_BIN = fileURLToPath(new URL('../../bin/acp-quota-shield.mjs', import.meta.url));
const PKG_PATH = fileURLToPath(new URL('../../package.json', import.meta.url));

export const SUPPORTED_CLIENTS = ['claude', 'codex', 'agy'];
const SHIELD_MARKER = 'acp-quota-shield';

export function resolveClientConfigPath(client, { scope = 'project', cwd = process.cwd(), homeDir = os.homedir() } = {}) {
  const root = scope === 'user' ? homeDir : cwd;
  if (client === 'claude') return path.join(root, '.claude', 'settings.json');
  if (client === 'codex') return path.join(root, '.codex', 'hooks.json');
  if (client === 'agy') {
    return scope === 'user'
      ? path.join(homeDir, '.gemini', 'config', 'hooks.json')
      : path.join(cwd, '.agents', 'hooks.json');
  }
  throw new Error(`Unsupported client "${client}". Expected one of: ${SUPPORTED_CLIENTS.join(', ')}`);
}

function buildHookCommand(client, { nodeBin = process.execPath, cliBin = DEFAULT_CLI_BIN, strong = true, spillDir = null, statsFile = null, decision = 'allow' } = {}) {
  const parts = [shellQuote(nodeBin), shellQuote(cliBin)];
  if (client === 'claude') {
    parts.push('hook');
  } else {
    parts.push('pre-hook', '--client', client);
    if (client === 'agy' && decision && decision !== 'allow') parts.push('--decision', shellQuote(decision));
  }
  if (strong) parts.push('--strong');
  else parts.push('--no-strong');
  if (spillDir) parts.push('--spill-dir', shellQuote(path.resolve(spillDir)));
  if (statsFile) parts.push('--stats-file', shellQuote(path.resolve(statsFile)));
  return parts.join(' ');
}

function isShieldHandler(h) {
  return !!h && typeof h === 'object' && typeof h.command === 'string' && h.command.includes(SHIELD_MARKER);
}

function isShieldGroup(g) {
  return !!g && typeof g === 'object' && Array.isArray(g.hooks) && g.hooks.some(isShieldHandler);
}

function readJsonConfig(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, data: {} };
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return { exists: true, data: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected top-level JSON object in ${filePath}`);
  }
  return { exists: true, data: parsed };
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

function mergeHookEntry(client, existing, command) {
  const next = cloneJson(existing);
  if (client === 'claude' || client === 'codex') {
    const event = client === 'claude' ? 'PostToolUse' : 'PreToolUse';
    const matcher = client === 'claude' ? SLIM_MATCHER : 'Bash';
    if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) next.hooks = {};
    const list = Array.isArray(next.hooks[event]) ? next.hooks[event] : [];
    const entry = {
      matcher,
      hooks: [{ type: 'command', command }],
    };
    const filtered = list.filter((g) => !isShieldGroup(g));
    filtered.push(entry);
    next.hooks[event] = filtered;
    return next;
  }
  if (client === 'agy') {
    next['quota-shield'] = {
      PreToolUse: [
        {
          matcher: 'run_command',
          hooks: [{ type: 'command', command }],
        },
      ],
    };
    return next;
  }
  throw new Error(`Unsupported client "${client}"`);
}

function removeHookEntry(client, existing) {
  const next = cloneJson(existing);
  let removed = false;
  if (client === 'claude' || client === 'codex') {
    const event = client === 'claude' ? 'PostToolUse' : 'PreToolUse';
    if (next.hooks && typeof next.hooks === 'object' && Array.isArray(next.hooks[event])) {
      const before = next.hooks[event].length;
      const kept = [];
      for (const g of next.hooks[event]) {
        if (!g || typeof g !== 'object' || !Array.isArray(g.hooks)) {
          kept.push(g);
          continue;
        }
        const remHooks = g.hooks.filter((h) => !isShieldHandler(h));
        if (remHooks.length !== g.hooks.length) removed = true;
        if (remHooks.length > 0) kept.push({ ...g, hooks: remHooks });
      }
      if (kept.length !== before) removed = true;
      if (kept.length) next.hooks[event] = kept;
      else delete next.hooks[event];
      if (Object.keys(next.hooks).length === 0) delete next.hooks;
    }
    return { data: next, removed };
  }
  if (client === 'agy') {
    if (next['quota-shield']) {
      delete next['quota-shield'];
      removed = true;
    }
    for (const [k, v] of Object.entries(next)) {
      if (v && typeof v === 'object' && Array.isArray(v.PreToolUse) && v.PreToolUse.some(isShieldGroup)) {
        const kept = v.PreToolUse.filter((g) => !isShieldGroup(g));
        removed = true;
        if (kept.length) v.PreToolUse = kept;
        else delete next[k];
      }
    }
    return { data: next, removed };
  }
  throw new Error(`Unsupported client "${client}"`);
}

export function hasShieldHook(client, data) {
  if (!data || typeof data !== 'object') return false;
  if (client === 'claude' || client === 'codex') {
    const event = client === 'claude' ? 'PostToolUse' : 'PreToolUse';
    const list = data.hooks?.[event];
    return Array.isArray(list) && list.some(isShieldGroup);
  }
  if (client === 'agy') {
    for (const v of Object.values(data)) {
      if (v && typeof v === 'object' && Array.isArray(v.PreToolUse) && v.PreToolUse.some(isShieldGroup)) return true;
    }
    return false;
  }
  return false;
}

export function installHooks({
  clients = ['all'],
  scope = 'project',
  cwd = process.cwd(),
  homeDir = os.homedir(),
  strong = true,
  spillDir = null,
  statsFile = null,
  nodeBin = process.execPath,
  cliBin = DEFAULT_CLI_BIN,
  decision = 'allow',
  dryRun = false,
} = {}) {
  const list = clients.includes('all') ? [...SUPPORTED_CLIENTS] : [...new Set(clients)];
  const results = [];
  for (const client of list) {
    if (!SUPPORTED_CLIENTS.includes(client)) {
      throw new Error(`Unsupported client "${client}". Expected one of: ${SUPPORTED_CLIENTS.join(', ')}, all`);
    }
    const configPath = resolveClientConfigPath(client, { scope, cwd, homeDir });
    const { exists, data } = readJsonConfig(configPath);
    const command = buildHookCommand(client, { nodeBin, cliBin, strong, spillDir, statsFile, decision });
    const merged = mergeHookEntry(client, data, command);
    const changed = JSON.stringify(data) !== JSON.stringify(merged);
    if (!dryRun && (changed || !exists)) writeJsonAtomic(configPath, merged);
    results.push({
      client,
      scope,
      path: configPath,
      action: dryRun ? (changed || !exists ? 'would-write' : 'unchanged') : changed || !exists ? (exists ? 'updated' : 'created') : 'unchanged',
      command,
      preview: dryRun ? JSON.stringify(merged, null, 2) : undefined,
    });
  }
  return results;
}

export function uninstallHooks({
  clients = ['all'],
  scope = 'project',
  cwd = process.cwd(),
  homeDir = os.homedir(),
  dryRun = false,
} = {}) {
  const list = clients.includes('all') ? [...SUPPORTED_CLIENTS] : [...new Set(clients)];
  const results = [];
  for (const client of list) {
    if (!SUPPORTED_CLIENTS.includes(client)) {
      throw new Error(`Unsupported client "${client}". Expected one of: ${SUPPORTED_CLIENTS.join(', ')}, all`);
    }
    const configPath = resolveClientConfigPath(client, { scope, cwd, homeDir });
    if (!fs.existsSync(configPath)) {
      results.push({ client, scope, path: configPath, action: 'not-found' });
      continue;
    }
    const { data } = readJsonConfig(configPath);
    const { data: cleaned, removed } = removeHookEntry(client, data);
    if (!removed) {
      results.push({ client, scope, path: configPath, action: 'not-installed' });
      continue;
    }
    if (!dryRun) writeJsonAtomic(configPath, cleaned);
    results.push({
      client,
      scope,
      path: configPath,
      action: dryRun ? 'would-remove' : 'removed',
      preview: dryRun ? JSON.stringify(cleaned, null, 2) : undefined,
    });
  }
  return results;
}

export function inspectHooks({ cwd = process.cwd(), homeDir = os.homedir() } = {}) {
  const rows = [];
  for (const client of SUPPORTED_CLIENTS) {
    for (const scope of ['project', 'user']) {
      const configPath = resolveClientConfigPath(client, { scope, cwd, homeDir });
      let installed = false;
      let error = null;
      if (fs.existsSync(configPath)) {
        try {
          const { data } = readJsonConfig(configPath);
          installed = hasShieldHook(client, data);
        } catch (err) {
          error = err.message;
        }
      }
      rows.push({ client, scope, path: configPath, exists: fs.existsSync(configPath), installed, error });
    }
  }
  return rows;
}

export async function runDoctor({
  cwd = process.cwd(),
  homeDir = os.homedir(),
  spillDir = path.join(os.tmpdir(), 'acp-quota-shield-spill'),
  env = process.env,
  detectClis = true,
} = {}) {
  const checks = [];

  // 1. Node.js version >= 22
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    id: 'node-version',
    ok: major >= 22,
    detail: `Node.js v${process.versions.node} (requires >=22.0.0)`,
  });

  // 2. Zero runtime dependencies
  let depCount = 0;
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
    depCount = Object.keys(pkg.dependencies || {}).length;
    checks.push({ id: 'zero-deps', ok: depCount === 0, detail: `${depCount} runtime dependencies (v${pkg.version})` });
  } catch (err) {
    checks.push({ id: 'zero-deps', ok: false, detail: `Failed to read package.json: ${err.message}` });
  }

  // 3. Spill directory write & 0600 permission check
  let spillOk = false;
  let spillDetail = '';
  try {
    fs.mkdirSync(spillDir, { recursive: true, mode: 0o700 });
    const probe = path.join(spillDir, `.doctor-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(probe, 'ok', { mode: 0o600 });
    const mode = fs.statSync(probe).mode & 0o777;
    fs.rmSync(probe, { force: true });
    spillOk = process.platform === 'win32' || mode === 0o600;
    spillDetail = `${spillDir} (writable, mode 0${mode.toString(8)})`;
  } catch (err) {
    spillDetail = `${spillDir} (${err.message})`;
  }
  checks.push({ id: 'spill-dir', ok: spillOk, detail: spillDetail });

  // 4. Offline compression & PreToolUse safety self-test
  let selfOk = false;
  let selfDetail = '';
  const tmpSpill = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-shield-doctor-'));
  try {
    const slimmer = new Slimmer({ dir: tmpSpill });
    const sample =
      Array.from({ length: 300 }, (_, i) => `2026-12-17T00:00:00Z INFO step ${i} ok`).join('\n') +
      '\nERROR: synthetic self-test failure\n';
    const res = slimmer.apply(
      { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: sample, session_id: 'doctor' },
      { botId: 'doctor', strong: true },
    );
    const pct = res ? ((res.saved / sample.length) * 100).toFixed(1) : '0.0';
    const riskyBlocked = Object.keys(
      handlePreToolUse({ toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /tmp/x' } } }),
    ).length === 0;
    const agyWrapped = Boolean(
      handlePreToolUse({ toolCall: { name: 'run_command', args: { CommandLine: 'rg foo src' } } })?.overwrite?.CommandLine,
    );
    selfOk = Boolean(res && res.output.includes('synthetic self-test failure') && riskyBlocked && agyWrapped);
    selfDetail = `compressed ${sample.length} -> ${res ? res.output.length : sample.length} chars (-${pct}%), pre-hook safety=${riskyBlocked ? 'ok' : 'FAIL'}`;
  } catch (err) {
    selfDetail = err.message;
  } finally {
    fs.rmSync(tmpSpill, { recursive: true, force: true });
  }
  checks.push({ id: 'self-test', ok: selfOk, detail: selfDetail });

  const hooks = inspectHooks({ cwd, homeDir });
  const clis = detectClis ? await detectInstalledClis(env) : [];
  const ok = checks.every((c) => c.ok) && hooks.every((h) => !h.error);
  return { ok, checks, hooks, clis };
}

export function formatDoctorReport(report) {
  const lines = ['acp-quota-shield doctor', ''];
  lines.push('System checks:');
  for (const c of report.checks) {
    lines.push(`  ${c.ok ? '[OK]  ' : '[FAIL]'} ${c.id.padEnd(14)} ${c.detail}`);
  }
  lines.push('');
  lines.push('Configured hooks:');
  for (const h of report.hooks) {
    const status = h.error ? `ERROR (${h.error})` : h.installed ? 'installed' : 'not installed';
    lines.push(`  ${h.client.padEnd(7)} (${h.scope.padEnd(7)}) ${status.padEnd(14)} ${h.path}`);
  }
  if (report.clis?.length) {
    lines.push('');
    lines.push('Detected agent CLIs:');
    for (const r of report.clis) {
      const status = r.installed ? `installed (${r.version || 'unknown'})` : 'not found';
      lines.push(`  ${r.id.padEnd(12)} [${r.protocol.padEnd(16)}] ${status}`);
    }
  }
  lines.push('');
  lines.push(`Overall: ${report.ok ? 'HEALTHY' : 'ISSUES FOUND'}`);
  return lines.join('\n') + '\n';
}

export function formatStatsReport(report, { range = 'all' } = {}) {
  const t = report?.total || {};
  const calls = Number(t.n) || 0;
  const hits = Number(t.hit) || 0;
  const before = Number(t.before) || 0;
  const saved = Number(t.saved) || 0;
  const tokensSaved = Number(t.tokensSaved ?? t.tokens) || 0;
  const tokensBefore = Number(t.tokensBefore) || 0;
  const tokensAfter = t.tokensAfter ?? (tokensBefore - tokensSaved);
  const tokenSavePct = tokensBefore ? ((tokensSaved / tokensBefore) * 100).toFixed(1) : '0.0';
  const hitPct = calls ? ((hits / calls) * 100).toFixed(1) : '0.0';
  const savePct = before ? ((saved / before) * 100).toFixed(1) : '0.0';
  const lines = [
    `Quota Shield Savings (${range})`,
    '------------------------------------------------------------',
    `Tool calls scanned : ${calls.toLocaleString('en-US')} (${hits.toLocaleString('en-US')} compressed, ${hitPct}% hit rate)`,
    `Characters saved   : ${saved.toLocaleString('en-US')} / ${before.toLocaleString('en-US')} (-${savePct}%)`,
    `Est. tokens saved  : ~${tokensSaved.toLocaleString('en-US')} tokens (${tokenSavePct}%)`,
    `Est. tokens before : ~${tokensBefore.toLocaleString('en-US')}`,
    `Est. tokens after  : ~${tokensAfter.toLocaleString('en-US')}`,
    `Breakdown (chars)  : crush=${(t.crush || 0).toLocaleString('en-US')}, tabs=${(t.tabs || 0).toLocaleString('en-US')}, json=${(t.json || 0).toLocaleString('en-US')}, repeats=${(t.repeats || 0).toLocaleString('en-US')}, reminders=${(t.reminders || 0).toLocaleString('en-US')}`,
  ];
  const entries = Object.entries(report?.byBot || {}).sort((a, b) => (b[1].saved || 0) - (a[1].saved || 0));
  if (entries.length) {
    lines.push('');
    lines.push('By agent / session:');
    lines.push(`  ${'ID'.padEnd(20)} ${'Calls'.padStart(7)} ${'Hits'.padStart(6)} ${'Saved%'.padStart(7)} ${'Tokens saved (est.)'.padStart(19)}`);
    for (const [id, c] of entries) {
      const pct = c.before ? `${((c.saved / c.before) * 100).toFixed(1)}%` : '0.0%';
      lines.push(
        `  ${id.slice(0, 20).padEnd(20)} ${String(c.n || 0).padStart(7)} ${String(c.hit || 0).padStart(6)} ${pct.padStart(7)} ${(c.tokensSaved ?? c.tokens ?? 0).toLocaleString('en-US').padStart(19)}`,
      );
    }
  }
  return lines.join('\n') + '\n';
}
