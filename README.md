# codex-acp-shield

[![CI](https://github.com/huyntcua/codex-acp-shield/actions/workflows/ci.yml/badge.svg)](https://github.com/huyntcua/codex-acp-shield/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-brightgreen.svg)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](package.json)

**Zero-dependency multi-core ACP & OpenAI Codex bridge + Quota Shield** — deterministic, cache-preserving tool-output compression, lossless spill-to-disk recall, and cross-core session handoff for coding agents.

---

## Why This Exists

Running coding agents (`codex`, `claude`, `copilot`, `opencode`, `agy`, `gemini`) on real repositories hits two recurring bottlenecks:

1. **Tool outputs burn context and break prompt caching.**
   Rewriting conversation history in a middlebox proxy invalidates provider prompt caches from the edited turn onward. **Quota Shield** compresses noisy tool outputs **at the source** — before they first enter model context — so prompt prefixes stay immutable and every saved token removes both a cache write and every subsequent cache read.
2. **Each coding CLI speaks a different protocol and locks in its own session.**
   `codex app-server` uses custom JSON-RPC thread/turn events, ACP agents (`copilot --acp`, `agy acp`, `opencode acp`, `gemini --experimental-acp`) diverge on MCP transport (HTTP vs stdio) and usage accounting, and switching runtimes mid-task normally loses context or wastes an LLM call summarizing transcripts.

`codex-acp-shield` solves both in a single, auditable, **zero-dependency** Node.js 22+ package and CLI.

---

## Architecture

```text
                    ┌──────────────────────────────────────────┐
                    │       CLI / MCP Server / Host App        │
                    └────────────────────┬─────────────────────┘
                                         │
          ┌──────────────────────────────┴──────────────────────────────┐
          ▼                                                             ▼
┌────────────────────────────────────┐        ┌──────────────────────────────────────────┐
│           Quota Shield             │        │       Multi-Core ACP / Codex Bridge      │
│  src/shield/{slim,crush,recall}    │        │  src/bridge/{codex,acp,mcp-http,router}  │
├────────────────────────────────────┤        ├──────────────────────────────────────────┤
│ • Lossless tier (reconstructible): │        │ • Codex `codex app-server` JSON-RPC      │
│   tab deltas, reminder dedupe,     │◄──────►│   isolated multi-profile CODEX_HOME (1-5)│
│   JSON tables, run collapsing      │ inline │ • ACP JSON-RPC runtime (Copilot, Agy,    │
│ • Strong tier (crush.mjs):         │ shield │   OpenCode, Gemini, custom ACP CLIs)     │
│   logs, CSV/SQL/MD tables, diffs,  │        │ • Loopback HTTP MCP + stdio→HTTP bridge  │
│   grep, HTML outline, path trees   │        │ • Symlink-safe workspace edit guard &    │
│ • Lossless spill-to-disk (0600) +  │        │   stall-proof per-volume FS guard        │
│   safe line-range/grep recall      │        │ • Cross-core handoff & native replay     │
│ • Standalone MCP stdio server      │        │   (`codexItems`, `claudeLines`, masking) │
└────────────────────────────────────┘        └──────────────────────────────────────────┘
```

---

## Real Benchmark Results

Measured with `npm run bench:check` (Node.js 24, zero LLM calls, lossless roundtrip assertions + spill-to-disk recall verification enabled):

| Workload | Raw chars | Lossless | Strong | Strong savings | Time |
|---|---:|---:|---:|---:|---:|
| CI test log (1,150 lines + error) | 84,246 | 84,246 | 885 | 98.9% | 10.4 ms |
| JSON API array (250 PR objects) | 57,581 | 19,620 | 1,220 | 97.9% | 6.5 ms |
| CSV metrics (300 rows + anomaly) | 13,262 | 13,262 | 799 | 94.0% | 3.4 ms |
| HTML docs page (~33 KB) | 33,217 | 33,217 | 3,319 | 90.0% | 6.6 ms |
| Grep output (350 hits / 14 files) | 30,294 | 30,294 | 2,151 | 92.9% | 1.4 ms |
| Browser Tab Context (12 turns) | 9,627 | 2,510 | 2,836 | 70.5% | 0.6 ms |
| **Total** | **228,227** | **183,149 (-19.8%)** | **11,210** | **95.1% (~110,679 tokens)** | **28.8 ms** |

Key safety guarantees enforced by tests:
- Viewer commands (`cat`, `sed`, `head`, `tail`, `nl`, etc.) and file-edit tools (`Read`/`Edit`/`Write`) are **never modified**, so agents always see exact characters before editing code.
- Strong compression **always writes the lossless full output to disk first** (mode `0600`, wrapped at 2,000 chars/line for safe line reads); if disk write fails, the original output is returned unmodified.
- Critical signals (errors, stack traces, non-zero exit summaries, outlier table rows) are kept inline alongside the spill file path and line count.

---

## Quick Start

Requires **Node.js 22+**. Zero runtime dependencies (`npm install` is not required to run from source).

```bash
git clone https://github.com/huyntcua/codex-acp-shield.git
cd codex-acp-shield
npm test
npm run bench
```

### 1. Use Quota Shield as an MCP Server (Codex CLI, Claude Code, OpenCode, Cline, Cursor)

Expose `shield_exec`, `shield_compress`, `shield_read`, and `shield_stats` over MCP stdio:

```bash
node bin/codex-acp-shield.mjs mcp --strong --spill-dir ~/.cache/quota-shield
```

**Example `~/.codex/config.toml` entry for OpenAI Codex CLI:**

```toml
[mcp_servers.quota_shield]
command = "node"
args = ["/path/to/codex-acp-shield/bin/codex-acp-shield.mjs", "mcp", "--strong"]
```

Pass `--no-exec` if you only want `shield_compress`, `shield_read`, and `shield_stats` without shell execution.

### 2. Wrap Any Command or Pipe Output

```bash
# Run a noisy test suite with Quota Shield + preserve exit code
node bin/codex-acp-shield.mjs run --strong --stats -- npm test

# Or pipe arbitrary output from stdin
curl -s https://api.github.com/repos/openai/codex/issues | \
  node bin/codex-acp-shield.mjs slim --strong --tool mcp__github__list_issues --stats
```

### 3. Drop-In Claude Code `PostToolUse` Hook

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Bash|mcp__.*",
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/codex-acp-shield/bin/codex-acp-shield.mjs hook --strong"
          }
        ]
      }
    ]
  }
}
```

### 4. Detect Local Agent CLIs & Convert Cross-Core Handoffs

```bash
# Detect installed Codex, Claude, Copilot, Antigravity, OpenCode, Gemini CLIs
node bin/codex-acp-shield.mjs detect

# Convert a portable JSONL transcript to OpenAI Codex `thread/inject_items` format
node bin/codex-acp-shield.mjs handoff --from claude --to codex --in session.jsonl --format codex --mask

# Bridge a stdio-only MCP client to a loopback/HTTPS HTTP MCP server
node bin/codex-acp-shield.mjs mcp-bridge http://127.0.0.1:8787/mcp/<token>
```

---

## Programmatic API

### Unified Multi-Core Bridge (`Codex` + `ACP` + `Quota Shield`)

```js
import { createBridge, createPromptQueue } from 'codex-acp-shield';

const bridge = createBridge({
  spillDir: '/tmp/quota-shield-spill',
  strongShield: true,
});

const queue = createPromptQueue();
queue.push('Run the test suite and summarize any failures.');
queue.close();

// Switch `core` between 'codex', 'copilot', 'antigravity', 'opencode', 'gemini',
// or any custom ACP binary via `options.bin` / `options.acp`.
const session = bridge.open({
  core: 'codex',
  prompt: queue.iterable,
  options: {
    cwd: process.cwd(),
    model: 'gpt-5-codex',
    permissionMode: 'auto',
  },
});

for await (const event of session) {
  if (event.type === 'result') {
    console.log(event.result);
  }
}

console.log('Quota Shield savings:', bridge.stats('all').total);
```

### Cross-Core Handoff & Cold Replay

```js
import { buildHandoff, replayItems, codexItems, claudeLines } from 'codex-acp-shield';
// Or use bridge.buildHandoff({ from: 'claude', to: 'codex', entries, format: 'codex', mask: true })
```

See [docs/CODEX_INTEGRATION.md](docs/CODEX_INTEGRATION.md) for complete Codex CLI, multi-profile `codex app-server`, custom ACP adapter, and GitHub Actions Codex PR review recipes.

---

## Security & Operational Design

- **Loopback-only HTTP MCP server**: binds strictly to `127.0.0.1` with a 144-bit random route token; `mcp-bridge` refuses non-loopback plain HTTP URLs.
- **Strict tool permission verification**: ACP bridge never auto-approves based on free-form titles; it requires exact registered server identity, tool name, non-exec kind, and strict JSON Schema argument validation.
- **Symlink-safe workspace boundary checks**: `acceptEdits` resolves real paths (and detects broken symlinks via `lstat`) so path traversal cannot escape `cwd`.
- **Stall-proof filesystem guards (`src/bridge/dirs.mjs`)**: isolates per-volume concurrency and awake-clock timeouts so unresponsive external/network mounts fail fast instead of hanging the host.
- **Spill-file isolation (`src/shield/recall.mjs`)**: spill files are written with mode `0600`, auto-pruned by age/count/bytes, and `shield_read` enforces `realpath` containment inside `spillDir`.

See [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

---

## Roadmap

- [ ] Publish to npm under `codex-acp-shield`
- [x] Native `CSV` vs `grep` disambiguation when column 1 contains ISO-8601 timestamps (fixed in `v1.0.1`)
- [ ] First-class `codex` hook / middleware plugin integration when Codex CLI exposes tool-output hooks
- [ ] Streaming chunk compressor for very large (>16 MiB) build logs
- [ ] Additional tested ACP adapter profiles (Goose, Zed ACP agents)

---

## Contributing & License

Contributions, bug reports, and new ACP adapter tests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

Licensed under the [MIT License](LICENSE).
