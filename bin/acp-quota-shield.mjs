#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Slimmer } from '../src/shield/slim.mjs';
import { StreamCompressor, STREAM_THRESHOLD } from '../src/shield/stream.mjs';
import { serveShieldMcpStdio } from '../src/shield/mcp-server.mjs';
import { handlePreToolUse } from '../src/shield/pre-hook.mjs';
import { formatDoctorReport, formatStatsReport, installHooks, runDoctor, uninstallHooks } from '../src/shield/setup.mjs';
import { detectInstalledClis } from '../src/bridge/clis.mjs';
import { handoffNote, handoffText, missedBy } from '../src/bridge/handoff.mjs';
import { claudeLines, codexItems, replayItems } from '../src/bridge/replay.mjs';

const PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8')).version;

const HELP = `acp-quota-shield v${VERSION}
Multi-core ACP / Codex bridge + Quota Shield (zero-dependency Node.js CLI)

Usage:
  acp-quota-shield slim [--strong] [--tool <name>] [--command <cmd>] [--spill-dir <dir>] [--stats-file <file>] [--stats]
      Compress tool output read from stdin and print the result to stdout.

  acp-quota-shield run [--strong] [--spill-dir <dir>] [--stats-file <file>] [--bot-id <id>] [--stats] (-- <command...> | --shell-b64 <base64>)
      Run a command, compress stdout/stderr with Quota Shield, and preserve exit code.

  acp-quota-shield hook [--strong] [--spill-dir <dir>] [--stats-file <file>]
      Drop-in PostToolUse hook for Claude Code (reads hook JSON from stdin).

  acp-quota-shield pre-hook [--client agy|codex|auto] [--strong | --no-strong] [--spill-dir <dir>] [--stats-file <file>] [--shell <path>] [--decision <allow|ask|none>]
      Drop-in PreToolUse command-rewriting hook for Antigravity (hooks.json) and Codex (.codex/hooks.json).

  acp-quota-shield init [--client claude|codex|agy|all] [--scope project|user] [--cwd <dir>] [--spill-dir <dir>] [--stats-file <file>] [--strong | --no-strong] [--uninstall] [--dry-run] [--json]
      Safely install or uninstall Quota Shield hooks for Claude Code, Codex, and Antigravity without overwriting existing hooks.

  acp-quota-shield doctor [--cwd <dir>] [--spill-dir <dir>] [--no-detect] [--json]
      Run offline diagnostics (Node version, spill permissions, compression & safety self-test, configured hooks, detected CLIs).

  acp-quota-shield mcp [--strong | --no-strong] [--spill-dir <dir>] [--stats-file <file>] [--no-exec]
      Start the Quota Shield MCP stdio server (for Codex CLI, Claude Code, OpenCode, Cline, Cursor).

  acp-quota-shield mcp-bridge <http-mcp-url>
      Bridge line-delimited stdio JSON-RPC to a loopback/HTTPS HTTP MCP server.

  acp-quota-shield detect [--json]
      Detect installed coding-agent CLIs (Codex, Claude, Copilot, Antigravity, OpenCode, Gemini).

  acp-quota-shield handoff --from <core> --to <core> --in <transcript.jsonl> [--format text|codex|claude] [--mask]
      Convert a portable JSONL transcript into a cross-core handoff payload or native replay format.

  acp-quota-shield stats --file <stats.json> [--range 24h|7d|30d|all] [--pretty]
      Display estimated token and character savings from a stats JSON file.
      Ranges use local calendar days (24h means today).
`;

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  let afterDash = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (afterDash) {
      rest.push(a);
      continue;
    }
    if (a === '--') {
      afterDash = true;
      continue;
    }
    if (a.startsWith('--no-')) {
      flags[a.slice(5)] = false;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    rest.push(a);
  }
  return { flags, rest };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function defaultSpillDir(flags) {
  return typeof flags['spill-dir'] === 'string' && flags['spill-dir']
    ? path.resolve(flags['spill-dir'])
    : path.join(os.tmpdir(), 'acp-quota-shield-spill');
}

async function cmdSlim(argv) {
  const { flags } = parseFlags(argv);
  const strong = Boolean(flags.strong);
  const spillDir = strong ? defaultSpillDir(flags) : null;
  const toolName = typeof flags.tool === 'string' ? flags.tool : 'Bash';
  const command = typeof flags.command === 'string' ? flags.command : '';
  const threshold = Number(flags['stream-threshold']) > 0 ? Number(flags['stream-threshold']) : STREAM_THRESHOLD;
  const slimmer = new Slimmer({ dir: spillDir, file: typeof flags['stats-file'] === 'string' ? flags['stats-file'] : null });

  let input = '';
  let streamedRes = null;
  if (strong && spillDir) {
    const sc = new StreamCompressor({ spillDir, botId: 'cli', command, tool: toolName, threshold });
    for await (const chunk of process.stdin) sc.push(chunk);
    const fin = sc.finish();
    if (fin.streamed) streamedRes = fin;
    else input = fin.text;
  } else {
    input = await readStdin();
  }

  let output;
  let beforeLen;
  let saved = 0;
  if (streamedRes) {
    output = streamedRes.text;
    beforeLen = streamedRes.totalChars;
    saved = streamedRes.saved;
    slimmer.stats.add('cli', { n: 1, hit: 1, before: beforeLen, tabsBefore: 0, tabs: 0, reminders: 0, json: 0, repeats: 0, crush: saved });
    slimmer.flush();
  } else {
    const isMcp = toolName.startsWith('mcp__');
    const res = slimmer.apply(
      {
        tool_name: toolName,
        tool_input: command ? { command } : {},
        tool_response: isMcp ? [{ type: 'text', text: input }] : input,
        session_id: 'cli',
      },
      { botId: 'cli', strong },
    );
    slimmer.flush();
    output = res ? (isMcp ? res.output.map((b) => b.text).join('\n') : String(res.output)) : input;
    beforeLen = input.length;
    saved = res ? res.saved : 0;
  }
  await new Promise((resolve) => process.stdout.write(output, () => resolve()));
  if (flags.stats) {
    const pct = beforeLen ? ((saved / beforeLen) * 100).toFixed(1) : '0.0';
    await new Promise((resolve) =>
      process.stderr.write(`\n[quota-shield] ${beforeLen} -> ${output.length} chars (saved ${saved}, ${pct}%)\n`, () => resolve()),
    );
  }
}

async function cmdRun(argv) {
  const dashIdx = argv.indexOf('--');
  const flagPart = dashIdx >= 0 ? argv.slice(0, dashIdx) : argv;
  const cmdPart = dashIdx >= 0 ? argv.slice(dashIdx + 1) : [];
  const { flags, rest } = parseFlags(flagPart);
  const shellB64 = typeof flags['shell-b64'] === 'string' && flags['shell-b64'] ? flags['shell-b64'] : null;
  const execArgs = cmdPart.length ? cmdPart : rest;
  if (!shellB64 && !execArgs.length) {
    process.stderr.write('Error: provide a command after `--` or via `--shell-b64` (example: acp-quota-shield run --strong -- npm test)\n');
    process.exit(2);
  }
  const strong = Boolean(flags.strong);
  const spillDir = strong ? defaultSpillDir(flags) : null;
  const botId = typeof flags['bot-id'] === 'string' && flags['bot-id'] ? flags['bot-id'] : 'run';
  const threshold = Number(flags['stream-threshold']) > 0 ? Number(flags['stream-threshold']) : STREAM_THRESHOLD;
  const slimmer = new Slimmer({ dir: spillDir, file: typeof flags['stats-file'] === 'string' ? flags['stats-file'] : null });

  let child;
  let commandStr;
  if (shellB64) {
    try {
      commandStr = Buffer.from(shellB64, 'base64').toString('utf8');
    } catch {
      process.stderr.write('Error: invalid base64 value for --shell-b64\n');
      process.exit(2);
    }
    const shellPath =
      typeof flags.shell === 'string' && flags.shell
        ? flags.shell
        : process.platform === 'win32'
          ? process.env.ComSpec || 'cmd.exe'
          : process.env.SHELL || '/bin/sh';
    const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', commandStr] : ['-c', commandStr];
    child = spawn(shellPath, shellArgs, { stdio: ['inherit', 'pipe', 'pipe'] });
  } else {
    commandStr = execArgs.join(' ');
    child = spawn(execArgs[0], execArgs.slice(1), { stdio: ['inherit', 'pipe', 'pipe'] });
  }
  const outStream = strong && spillDir ? new StreamCompressor({ spillDir, botId, command: commandStr, tool: 'Bash', threshold }) : null;
  const errStream = strong && spillDir ? new StreamCompressor({ spillDir, botId, command: commandStr, tool: 'Bash', threshold }) : null;
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => {
    if (outStream) outStream.push(c);
    else stdout += c.toString('utf8');
  });
  child.stderr.on('data', (c) => {
    if (errStream) errStream.push(c);
    else stderr += c.toString('utf8');
  });

  const code = await new Promise((resolve) => {
    child.once('error', (err) => {
      const msg = err.message + '\n';
      if (errStream) errStream.push(msg);
      else stderr += msg;
      resolve(127);
    });
    child.once('close', (c) => resolve(c ?? 1));
  });

  const outFin = outStream ? outStream.finish() : { streamed: false, text: stdout };
  const errFin = errStream ? errStream.finish() : { streamed: false, text: stderr };

  let outStdout = outFin.text;
  let outStderr = errFin.text;
  const before = (outFin.streamed ? outFin.totalChars : outFin.text.length) + (errFin.streamed ? errFin.totalChars : errFin.text.length);
  let saved = (outFin.streamed ? outFin.saved : 0) + (errFin.streamed ? errFin.saved : 0);

  if (outFin.streamed || errFin.streamed) {
    const res = slimmer.apply({
      tool_name: 'Bash',
      tool_input: { command: commandStr },
      tool_response: { stdout: outFin.streamed ? '' : outFin.text, stderr: errFin.streamed ? '' : errFin.text },
      session_id: botId,
    }, { botId, strong, recordStats: false });
    const crush = saved + (res?.by.crush ?? 0);
    if (res) {
      if (!outFin.streamed) outStdout = res.output.stdout;
      if (!errFin.streamed) outStderr = res.output.stderr;
      saved += res.saved;
    }
    slimmer.stats.add(botId, { ...res?.by, n: 1, hit: 1, before, crush });
    slimmer.flush();
  } else {
    const res = slimmer.apply(
      { tool_name: 'Bash', tool_input: { command: commandStr }, tool_response: { stdout: outFin.text, stderr: errFin.text }, session_id: botId },
      { botId, strong },
    );
    slimmer.flush();
    if (res) {
      outStdout = res.output.stdout;
      outStderr = res.output.stderr;
      saved = res.saved;
    }
  }

  const writeStream = (stream, chunk) =>
    chunk ? new Promise((resolve) => stream.write(chunk, () => resolve())) : Promise.resolve();
  await writeStream(process.stdout, outStdout);
  await writeStream(process.stderr, outStderr);
  if (flags.stats) {
    const pct = before ? ((saved / before) * 100).toFixed(1) : '0.0';
    await writeStream(process.stderr, `[quota-shield] ${before} -> ${before - saved} chars (saved ${saved}, ${pct}%)\n`);
  }
  process.exitCode = code;
}

async function cmdPreHook(argv) {
  const { flags } = parseFlags(argv);
  const raw = (await readStdin()).trim();
  if (!raw) return;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    // Fail-open on malformed stdin so the host agent loop is never disrupted.
    process.stdout.write('{}\n');
    return;
  }
  const client = typeof flags.client === 'string' && flags.client ? flags.client : 'auto';
  const strong = flags.strong !== false;
  const spillDir = typeof flags['spill-dir'] === 'string' && flags['spill-dir'] ? path.resolve(flags['spill-dir']) : null;
  const statsFile = typeof flags['stats-file'] === 'string' && flags['stats-file'] ? path.resolve(flags['stats-file']) : null;
  const shell = typeof flags.shell === 'string' && flags.shell ? flags.shell : null;
  const decision = flags.decision === 'none' || flags.decision === false ? '' : typeof flags.decision === 'string' ? flags.decision : 'allow';
  const reply = handlePreToolUse(payload, { client, strong, spillDir, statsFile, shell, decision });
  if (reply !== null) process.stdout.write(JSON.stringify(reply) + '\n');
}

async function cmdHook(argv) {
  const { flags } = parseFlags(argv);
  const raw = (await readStdin()).trim();
  if (!raw) return;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stderr.write('Invalid JSON hook payload on stdin.\n');
    process.exit(2);
  }
  const strong = Boolean(flags.strong);
  const spillDir = strong ? defaultSpillDir(flags) : null;
  const slimmer = new Slimmer({ dir: spillDir, file: typeof flags['stats-file'] === 'string' ? flags['stats-file'] : null });
  const res = slimmer.apply(payload, { botId: payload.session_id || 'hook', strong });
  slimmer.flush();
  if (!res) return;
  const isMcp = String(payload.tool_name || '').startsWith('mcp__');
  const reply = isMcp
    ? { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedMCPToolOutput: res.output } }
    : { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: res.output }, saved: res.saved, before: res.before, by: res.by };
  process.stdout.write(JSON.stringify(reply) + '\n');
}

function cmdMcp(argv) {
  const { flags } = parseFlags(argv);
  serveShieldMcpStdio({
    spillDir: defaultSpillDir(flags),
    statsFile: typeof flags['stats-file'] === 'string' ? flags['stats-file'] : null,
    strong: flags.strong !== false,
    allowExec: flags.exec !== false,
  });
}

function cmdMcpBridge(argv) {
  const target = argv[0];
  if (!target) {
    process.stderr.write('Usage: acp-quota-shield mcp-bridge <http-mcp-url>\n');
    process.exit(2);
  }
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    process.stderr.write('Invalid URL.\n');
    process.exit(2);
  }
  const allowed = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'));
  if (!allowed) {
    process.stderr.write('Refusing insecure non-loopback HTTP URL. Use http://127.0.0.1, http://localhost, or https://.\n');
    process.exit(2);
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const out = (s) => process.stdout.write(s + '\n');
  let inFlight = 0;
  let closed = false;
  const maybeExit = () => {
    if (closed && inFlight === 0) process.exit(0);
  };
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    inFlight++;
    let id;
    try {
      id = JSON.parse(line).id;
    } catch {}
    try {
      const r = await fetch(parsed.href, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: line,
      });
      const t = (await r.text()).trim();
      if (t) out(t);
    } catch (e) {
      if (id !== undefined && id !== null) {
        out(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: e?.message || String(e) } }));
      }
    } finally {
      inFlight--;
      maybeExit();
    }
  });
  rl.on('close', () => {
    closed = true;
    maybeExit();
  });
}

async function cmdDetect(argv) {
  const { flags } = parseFlags(argv);
  const rows = await detectInstalledClis(process.env);
  if (flags.json) {
    process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
    return;
  }
  for (const r of rows) {
    const status = r.installed ? `installed (${r.version || 'unknown'}) — ${r.bin}` : 'not found';
    process.stdout.write(`${r.id.padEnd(12)} [${r.protocol.padEnd(16)}] ${status}\n`);
  }
}

async function cmdHandoff(argv) {
  const { flags } = parseFlags(argv);
  const from = typeof flags.from === 'string' ? flags.from : 'claude';
  const to = typeof flags.to === 'string' ? flags.to : 'codex';
  const format = typeof flags.format === 'string' ? flags.format : 'text';
  const mask = Boolean(flags.mask);
  const raw = typeof flags.in === 'string' ? fs.readFileSync(flags.in, 'utf8') : await readStdin();
  const entries = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l, idx) => {
      const e = JSON.parse(l);
      if (e.seq === undefined) e.seq = idx + 1;
      if (e.ts === undefined) e.ts = Date.now();
      return e;
    });
  const missed = missedBy(to, entries, 0, Infinity, true);
  if (format === 'codex') {
    const rep = replayItems(missed, { mask });
    process.stdout.write(JSON.stringify({ note: handoffNote({ from, to, native: true }), items: codexItems(rep.items) }, null, 2) + '\n');
  } else if (format === 'claude') {
    const rep = replayItems(missed, { mask });
    const lines = claudeLines(rep.items, {
      sessionId: typeof flags['session-id'] === 'string' ? flags['session-id'] : 'handoff-session',
      cwd: typeof flags.cwd === 'string' ? flags.cwd : process.cwd(),
      model: typeof flags.model === 'string' ? flags.model : 'claude-sonnet',
    });
    process.stdout.write(lines.join('\n') + '\n');
  } else {
    const h = handoffText(missed);
    process.stdout.write(handoffNote({ from, to, body: h.text }) + '\n');
  }
}

function cmdStats(argv) {
  const { flags } = parseFlags(argv);
  if (typeof flags.file !== 'string' || !flags.file) {
    process.stderr.write('Usage: acp-quota-shield stats --file <stats.json> [--range 24h|7d|30d|all] [--pretty]\n');
    process.exit(2);
  }
  const slimmer = new Slimmer({ file: flags.file });
  const range = flags.range ?? 'all';
  const rangeDays = { '24h': 1, '7d': 7, '30d': 30 };
  if (range !== 'all' && !Object.hasOwn(rangeDays, range)) {
    process.stderr.write('Invalid stats range. Use 24h, 7d, 30d, or all.\n');
    process.exit(2);
  }
  let dates;
  if (range !== 'all') {
    const from = new Date();
    const to = from.toLocaleDateString('sv-SE');
    from.setDate(from.getDate() - rangeDays[range] + 1);
    dates = { from: from.toLocaleDateString('sv-SE'), to };
  }
  const report = slimmer.report(dates);
  if (flags.pretty) {
    process.stdout.write(formatStatsReport(report, { range }));
  } else {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  }
}

function cmdInit(argv) {
  const { flags } = parseFlags(argv);
  const rawClients = typeof flags.client === 'string' && flags.client ? flags.client : 'all';
  const clients = rawClients.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const scope = flags.scope === 'user' ? 'user' : 'project';
  const cwd = typeof flags.cwd === 'string' && flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const homeDir = typeof flags.home === 'string' && flags.home ? path.resolve(flags.home) : os.homedir();
  const dryRun = Boolean(flags['dry-run']);
  let results;
  try {
    if (flags.uninstall) {
      results = uninstallHooks({ clients, scope, cwd, homeDir, dryRun });
    } else {
      results = installHooks({
        clients,
        scope,
        cwd,
        homeDir,
        strong: flags.strong !== false,
        spillDir: typeof flags['spill-dir'] === 'string' && flags['spill-dir'] ? flags['spill-dir'] : null,
        statsFile: typeof flags['stats-file'] === 'string' && flags['stats-file'] ? flags['stats-file'] : null,
        decision: typeof flags.decision === 'string' ? flags.decision : 'allow',
        dryRun,
      });
    }
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(2);
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(results, null, 2) + '\n');
    return;
  }
  for (const r of results) {
    process.stdout.write(`${r.client.padEnd(7)} (${r.scope}) [${r.action}] ${r.path}\n`);
    if (dryRun && r.preview) process.stdout.write(`${r.preview}\n`);
  }
}

async function cmdDoctor(argv) {
  const { flags } = parseFlags(argv);
  const cwd = typeof flags.cwd === 'string' && flags.cwd ? path.resolve(flags.cwd) : process.cwd();
  const homeDir = typeof flags.home === 'string' && flags.home ? path.resolve(flags.home) : os.homedir();
  const spillDir = defaultSpillDir(flags);
  const report = await runDoctor({
    cwd,
    homeDir,
    spillDir,
    detectClis: flags.detect !== false,
  });
  if (flags.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatDoctorReport(report));
  }
  if (!report.ok) process.exitCode = 1;
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
  process.stdout.write(HELP);
} else if (cmd === '--version' || cmd === '-v') {
  process.stdout.write(`${VERSION}\n`);
} else if (cmd === 'slim') {
  await cmdSlim(rest);
} else if (cmd === 'run') {
  await cmdRun(rest);
} else if (cmd === 'hook') {
  await cmdHook(rest);
} else if (cmd === 'pre-hook') {
  await cmdPreHook(rest);
} else if (cmd === 'mcp') {
  cmdMcp(rest);
} else if (cmd === 'mcp-bridge') {
  cmdMcpBridge(rest);
} else if (cmd === 'detect') {
  await cmdDetect(rest);
} else if (cmd === 'handoff') {
  await cmdHandoff(rest);
} else if (cmd === 'stats') {
  cmdStats(rest);
} else if (cmd === 'init') {
  cmdInit(rest);
} else if (cmd === 'doctor') {
  await cmdDoctor(rest);
} else {
  process.stderr.write(`Unknown command: ${cmd}\n\n${HELP}`);
  process.exit(2);
}
