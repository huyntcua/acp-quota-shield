// Quota Shield — PreToolUse command-rewriting hook for Antigravity (agy) & OpenAI Codex.
//
// Neither Antigravity nor Codex currently allows PostToolUse hooks to mutate raw
// stdout/stderr before it enters the model context. Both, however, support
// PreToolUse argument rewriting (`overwrite.CommandLine` in Antigravity hooks.json
// and `hookSpecificOutput.updatedInput.command` in Codex .codex/hooks.json).
//
// This module safely rewrites eligible shell commands into
// `node <cli> run --strong --shell-b64 <base64>` so stdout/stderr is compressed
// and spilled (mode 0600) BEFORE the agent reads it — keeping prompt caches intact.
//
// Safety invariants:
//   - Never wraps viewer commands (`isViewer(cmd, 'Bash')`).
//   - Never wraps interactive, daemon, background, or already-wrapped commands.
//   - Never wraps or auto-allows destructive/high-risk commands: passes through
//     untouched so the host's permission guard / approval prompt handles them.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isViewer } from './crush.mjs';

const DEFAULT_CLI_BIN = fileURLToPath(new URL('../../bin/acp-quota-shield.mjs', import.meta.url));

const ALREADY_WRAPPED = /\b(?:acp-quota-shield|quota-shield)\b|\b--shell-b64\b/;

const INTERACTIVE_OR_BG =
  /(?:^|[;&|\n]\s*)(?:vim|nvim|vi|nano|emacs|less|more|top|htop|btop|tmux|screen|ssh|sftp|ftp|telnet|watch|nohup|su|sudo|passwd|mysql|psql|sqlite3|sqlplus|irb|pry)\b|\btail\s+-[a-zA-Z]*[fF]\b|(?:^|[^&])&\s*$/;

// High-risk / destructive patterns that must ALWAYS pass through untouched so
// PreToolUse never auto-allows or obscures them from host permission guards.
const RISKY_COMMAND =
  /\brm\s+[^\n;|&]*(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive[^\n;|&]*--force|--force[^\n;|&]*--recursive|\s+\/(?:\s|$))|\bsudo\b|\bmkfs(?:\.\w+)?\b|\bdd\s+if=|\b(?:shutdown|reboot|halt|poweroff)\b|\bchmod\s+-R\s+777\b|\bgit\s+(?:push\s+[^\n;|&]*(?:--force|-f\b)|reset\s+--hard\b|clean\s+[^\n;|&]*-[a-zA-Z]*f)|\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b|\bkubectl\s+delete\b|\bterraform\s+destroy\b|\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z|da|k)?sh\b|>\s*\/dev\/(?:sd|disk|nvme)/i;

export function shellQuote(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function shouldWrapCommand(command, { isDaemon = false, spillDir = null, allowRisky = false } = {}) {
  if (isDaemon) return { wrap: false, reason: 'daemon' };
  const cmd = String(command || '').trim();
  if (!cmd || cmd.length < 2) return { wrap: false, reason: 'empty' };
  if (ALREADY_WRAPPED.test(cmd)) return { wrap: false, reason: 'already-wrapped' };
  if (spillDir && cmd.includes(path.basename(spillDir))) return { wrap: false, reason: 'spill-read' };
  if (!allowRisky && RISKY_COMMAND.test(cmd)) return { wrap: false, reason: 'risky' };
  if (INTERACTIVE_OR_BG.test(cmd)) return { wrap: false, reason: 'interactive-or-bg' };
  if (isViewer(cmd, 'Bash')) return { wrap: false, reason: 'viewer' };
  return { wrap: true, reason: 'ok' };
}

export function wrapShellCommand(
  command,
  {
    nodeBin = process.execPath,
    cliBin = DEFAULT_CLI_BIN,
    strong = true,
    spillDir = null,
    statsFile = null,
    botId = null,
    shell = null,
  } = {},
) {
  const b64 = Buffer.from(String(command), 'utf8').toString('base64');
  const parts = [shellQuote(nodeBin), shellQuote(cliBin), 'run'];
  if (strong) parts.push('--strong');
  if (spillDir) parts.push('--spill-dir', shellQuote(spillDir));
  if (statsFile) parts.push('--stats-file', shellQuote(statsFile));
  if (botId) parts.push('--bot-id', shellQuote(String(botId)));
  if (shell) parts.push('--shell', shellQuote(shell));
  parts.push('--shell-b64', b64);
  return parts.join(' ');
}

export function detectPreHookClient(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.toolCall && typeof payload.toolCall === 'object') return 'agy';
  if (typeof payload.tool_name === 'string' || payload.tool_input) return 'codex';
  return null;
}

export function handlePreToolUse(
  payload,
  {
    client = 'auto',
    strong = true,
    spillDir = null,
    statsFile = null,
    nodeBin = process.execPath,
    cliBin = DEFAULT_CLI_BIN,
    shell = null,
    decision = 'allow',
    allowRisky = false,
  } = {},
) {
  if (!payload || typeof payload !== 'object') return null;
  const target = client === 'auto' ? detectPreHookClient(payload) : client;

  if (target === 'agy') {
    const tc = payload.toolCall;
    if (!tc || tc.name !== 'run_command') return {};
    const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
    const cmd = typeof args.CommandLine === 'string' ? args.CommandLine : '';
    const check = shouldWrapCommand(cmd, { isDaemon: Boolean(args.IsDaemon), spillDir, allowRisky });
    if (!check.wrap) return {};
    const wrapped = wrapShellCommand(cmd, {
      nodeBin,
      cliBin,
      strong,
      spillDir,
      statsFile,
      botId: payload.conversationId || 'agy',
      shell,
    });
    const reply = { overwrite: { CommandLine: wrapped } };
    if (decision) reply.decision = decision;
    return reply;
  }

  if (target === 'codex') {
    const name = String(payload.tool_name || '');
    if (name !== 'Bash' && name !== 'commandExecution') return null;
    const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
    const cmd = typeof input.command === 'string' ? input.command : '';
    const check = shouldWrapCommand(cmd, { spillDir, allowRisky });
    if (!check.wrap) return null;
    const wrapped = wrapShellCommand(cmd, {
      nodeBin,
      cliBin,
      strong,
      spillDir,
      statsFile,
      botId: payload.session_id || 'codex',
      shell,
    });
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { command: wrapped },
      },
    };
  }

  return null;
}
