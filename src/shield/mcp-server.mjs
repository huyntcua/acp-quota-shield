// Standalone MCP stdio server exposing Quota Shield to Codex CLI, Claude Code,
// OpenCode, Cline, Cursor, and any MCP-compatible client. Zero external dependencies.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Slimmer } from './slim.mjs';
import { grepSpill, readSpillSlice } from './recall.mjs';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_EXEC_BYTES = 16 * 1024 * 1024;

export const SHIELD_MCP_TOOLS = [
  {
    name: 'shield_exec',
    description:
      'Execute a shell command and compress stdout/stderr at the source with Quota Shield. Full lossless output is spilled to disk when strong compression triggers, preserving prompt cache.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        cwd: { type: 'string', description: 'Optional working directory (defaults to server cwd).' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: MAX_TIMEOUT_MS, description: 'Command timeout in milliseconds.' },
        strong: { type: 'boolean', description: 'Enable strong deterministic compression with spill-to-disk (default: server setting).' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'shield_compress',
    description:
      'Compress an arbitrary tool output, log, JSON array, CSV table, HTML document, or diff using Quota Shield without invoking an LLM.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Raw output text to compress.' },
        tool: { type: 'string', description: 'Source tool name hint (e.g. Bash or mcp__fetch__get). Defaults to Bash.' },
        command: { type: 'string', description: 'Optional command hint (prevents compressing viewer commands like cat/sed).' },
        strong: { type: 'boolean', description: 'Enable strong compression with lossless spill-to-disk.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'shield_read',
    description:
      'Read an exact line range or search inside a full output file previously spilled to disk by Quota Shield.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Absolute path to the Quota Shield spill file.' },
        start_line: { type: 'integer', minimum: 1, description: '1-based inclusive starting line number.' },
        end_line: { type: 'integer', minimum: 1, description: '1-based inclusive ending line number.' },
        query: { type: 'string', description: 'Optional substring to search for instead of reading a fixed range.' },
        context: { type: 'integer', minimum: 0, maximum: 5, description: 'Context lines around each search match.' },
      },
      required: ['file'],
      additionalProperties: false,
    },
  },
  {
    name: 'shield_stats',
    description: 'Return cumulative character savings and estimated tokens before compression, after compression, and saved.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

function runShell(command, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
    const child = spawn(shell, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let overflow = false;
    let timedOut = false;

    const append = (cur, chunk) => {
      const s = chunk.toString('utf8');
      if (cur.length + s.length > MAX_EXEC_BYTES) {
        overflow = true;
        return cur + s.slice(0, Math.max(0, MAX_EXEC_BYTES - cur.length));
      }
      return cur + s;
    };
    child.stdout.on('data', (c) => { stdout = append(stdout, c); });
    child.stderr.on('data', (c) => { stderr = append(stderr, c); });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 1500).unref();
    }, Math.max(1000, Math.min(MAX_TIMEOUT_MS, timeoutMs)));
    timer.unref?.();

    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout, stderr: stderr || err.message, timedOut, overflow });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr, timedOut, overflow });
    });
  });
}

export function createShieldMcpHandler({
  spillDir = path.join(os.tmpdir(), 'acp-quota-shield-spill'),
  statsFile = null,
  strong = true,
  allowExec = true,
  defaultCwd = process.cwd(),
  sessionId = 'mcp',
} = {}) {
  fs.mkdirSync(spillDir, { recursive: true, mode: 0o700 });
  const slimmer = new Slimmer({ dir: spillDir, file: statsFile });

  async function callTool(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
    const err = (msg) => ({ content: [{ type: 'text', text: String(msg) }], isError: true });
    const ok = (text, isError = false) => ({ content: [{ type: 'text', text: String(text) }], isError });

    if (name === 'shield_stats') {
      const rep = slimmer.report();
      return ok(JSON.stringify(rep.total, null, 2));
    }

    if (name === 'shield_compress') {
      if (typeof args.text !== 'string') return err('Parameter "text" must be a string.');
      const toolName = typeof args.tool === 'string' && args.tool.trim() ? args.tool.trim() : 'Bash';
      const cmd = typeof args.command === 'string' ? args.command : '';
      const useStrong = typeof args.strong === 'boolean' ? args.strong : strong;
      const isMcp = toolName.startsWith('mcp__');
      const res = slimmer.apply(
        {
          tool_name: toolName,
          tool_input: cmd ? { command: cmd } : {},
          tool_response: isMcp ? [{ type: 'text', text: args.text }] : args.text,
          session_id: sessionId,
        },
        { botId: sessionId, strong: useStrong },
      );
      if (!res) return ok(args.text);
      const out = isMcp ? res.output.map((b) => b.text).join('\n') : String(res.output);
      return ok(out);
    }

    if (name === 'shield_read') {
      if (typeof args.file !== 'string' || !args.file.trim()) return err('Parameter "file" must be a non-empty path.');
      try {
        if (typeof args.query === 'string' && args.query.length > 0) {
          const hit = grepSpill(spillDir, args.file, args.query, { context: args.context ?? 0 });
          return ok(`Matches: ${hit.matches} (of ${hit.totalLines} lines)\n${hit.text || '(no matches)'}`);
        }
        const slice = readSpillSlice(spillDir, args.file, {
          startLine: args.start_line ?? 1,
          endLine: args.end_line ?? null,
        });
        return ok(`Lines ${slice.startLine}-${slice.endLine} of ${slice.totalLines}${slice.truncated ? ' (more available)' : ''}:\n${slice.text}`);
      } catch (e) {
        return err(e.message || String(e));
      }
    }

    if (name === 'shield_exec') {
      if (!allowExec) return err('shield_exec is disabled on this server instance.');
      if (typeof args.command !== 'string' || !args.command.trim()) return err('Parameter "command" must be a non-empty string.');
      const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? path.resolve(defaultCwd, args.cwd) : defaultCwd;
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return err(`Working directory does not exist: ${cwd}`);
      const useStrong = typeof args.strong === 'boolean' ? args.strong : strong;
      const timeoutMs = Number.isInteger(args.timeout_ms) ? args.timeout_ms : DEFAULT_TIMEOUT_MS;
      const run = await runShell(args.command, { cwd, timeoutMs });
      const slimmed = slimmer.apply(
        {
          tool_name: 'Bash',
          tool_input: { command: args.command },
          tool_response: { stdout: run.stdout, stderr: run.stderr },
          session_id: sessionId,
        },
        { botId: sessionId, strong: useStrong },
      );
      const outStdout = slimmed ? slimmed.output.stdout : run.stdout;
      const outStderr = slimmed ? slimmed.output.stderr : run.stderr;
      const parts = [];
      if (run.timedOut) parts.push(`[Timed out after ${timeoutMs}ms]`);
      if (run.overflow) parts.push('[Output truncated at 16 MiB capture cap]');
      if (outStdout) parts.push(outStdout);
      if (outStderr) parts.push(`[stderr]\n${outStderr}`);
      if (!parts.length) parts.push(`(exit code ${run.exitCode}, no output)`);
      if (run.exitCode !== 0) parts.push(`[exit code: ${run.exitCode}]`);
      return ok(parts.join('\n'), run.exitCode !== 0 || run.timedOut);
    }

    return err(`Unknown tool: "${name}"`);
  }

  async function handleRpc(msg) {
    if (!msg || typeof msg !== 'object' || msg.id === undefined || msg.id === null) return null;
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: msg.params?.protocolVersion || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'acp-quota-shield', title: 'Quota Shield MCP Server', version: '1.0.0' },
        });
      case 'tools/list':
        return reply({
          tools: allowExec ? SHIELD_MCP_TOOLS : SHIELD_MCP_TOOLS.filter((t) => t.name !== 'shield_exec'),
        });
      case 'tools/call':
        return reply(await callTool(msg.params?.name, msg.params?.arguments));
      case 'ping':
        return reply({});
      default:
        return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    }
  }

  return { slimmer, spillDir, callTool, handleRpc };
}

export function serveShieldMcpStdio(options = {}) {
  const handler = createShieldMcpHandler(options);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  let inFlight = 0;
  let closed = false;
  const maybeExit = () => {
    if (closed && inFlight === 0) {
      handler.slimmer.flush();
      process.exit(0);
    }
  };

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    inFlight++;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      inFlight--;
      maybeExit();
      return;
    }
    try {
      const resp = await handler.handleRpc(parsed);
      if (resp) write(resp);
    } catch (e) {
      if (parsed?.id !== undefined && parsed?.id !== null) {
        write({ jsonrpc: '2.0', id: parsed.id, error: { code: -32000, message: e?.message || String(e) } });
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

  return handler;
}
