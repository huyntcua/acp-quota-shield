// Discovery and version inspection for coding agent CLIs
// (Codex, Claude Code, GitHub Copilot CLI, Antigravity, OpenCode, Gemini CLI).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CLI_SPECS = {
  codex: {
    label: 'Codex CLI',
    bins: ['codex'],
    protocol: 'codex-app-server',
    docs: 'https://github.com/openai/codex',
  },
  claude: {
    label: 'Claude Code',
    bins: ['claude'],
    protocol: 'claude-code',
    docs: 'https://code.claude.com/docs/en/setup',
  },
  copilot: {
    label: 'GitHub Copilot CLI',
    bins: ['copilot'],
    protocol: 'acp',
    docs: 'https://docs.github.com/en/copilot/how-tos/copilot-cli',
  },
  antigravity: {
    label: 'Antigravity CLI',
    bins: ['agy', 'antigravity'],
    protocol: 'acp',
    docs: 'https://antigravity.google/docs/cli/install',
  },
  opencode: {
    label: 'OpenCode',
    bins: ['opencode'],
    protocol: 'acp',
    docs: 'https://opencode.ai',
  },
  gemini: {
    label: 'Gemini CLI',
    bins: ['gemini'],
    protocol: 'acp',
    docs: 'https://github.com/google-gemini/gemini-cli',
  },
  goose: {
    label: 'Goose CLI',
    bins: ['goose'],
    protocol: 'acp',
    docs: 'https://block.github.io/goose',
  },
  'claude-acp': {
    label: 'Zed Claude Code ACP',
    bins: ['claude-code-acp', 'claude-agent-acp'],
    protocol: 'acp',
    docs: 'https://github.com/zed-industries/claude-code-acp',
  },
  'codex-acp': {
    label: 'Zed Codex ACP',
    bins: ['codex-acp'],
    protocol: 'acp',
    docs: 'https://github.com/zed-industries/codex-acp',
  },
};

export function missingCli(core) {
  const s = CLI_SPECS[core];
  if (!s) return `CLI binary for runtime "${core}" was not found on PATH.`;
  return `${s.label} is not installed. See installation docs at ${s.docs} and ensure "${s.bins[0]}" is on PATH.`;
}

let overrides = {};
export function setCliPaths(map) {
  overrides = {};
  for (const [core, p] of Object.entries(map || {})) {
    if (typeof p === 'string' && path.isAbsolute(p)) overrides[core] = p;
  }
}

export const cliPathOverride = (core) => overrides[core] || '';

function extraDirs(env) {
  if (process.platform === 'win32') return [];
  const home = env.HOME || os.homedir();
  return [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin'];
}

export function findCli(core, env = process.env) {
  if (overrides[core]) return overrides[core];
  const s = CLI_SPECS[core];
  if (!s) return '';
  const dirs = new Set([...String(env.PATH || '').split(path.delimiter).filter(Boolean), ...extraDirs(env)]);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const name of s.bins) {
    for (const d of dirs) {
      for (const ext of exts) {
        const full = path.join(d, name + ext);
        try {
          fs.accessSync(full, fs.constants.X_OK);
          if (fs.statSync(full).isFile()) return full;
        } catch {}
      }
    }
  }
  return '';
}

export function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
  return m ? `${m[1]}.${m[2]}.${m[3]}` : '';
}

export function olderThan(a, b) {
  if (!a || !b) return false;
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}

const versions = new Map();
export function cliVersion(bin, env = process.env) {
  if (!bin) return Promise.resolve('');
  if (!versions.has(bin)) {
    const job = new Promise((resolve) => {
      execFile(bin, ['--version'], { env, cwd: os.homedir(), timeout: 8000 }, (_err, stdout, stderr) =>
        resolve(parseVersion(`${stdout || ''} ${stderr || ''}`)),
      );
    });
    versions.set(bin, job);
    job.then((v) => v || versions.delete(bin));
  }
  return versions.get(bin);
}

export async function detectInstalledClis(env = process.env) {
  const entries = await Promise.all(
    Object.entries(CLI_SPECS).map(async ([id, spec]) => {
      const bin = findCli(id, env);
      const version = bin ? await cliVersion(bin, env) : '';
      return { id, label: spec.label, protocol: spec.protocol, installed: Boolean(bin), bin: bin || null, version: version || null };
    }),
  );
  return entries;
}
