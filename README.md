# acp-quota-shield

[![CI](https://github.com/huyntcua/acp-quota-shield/actions/workflows/ci.yml/badge.svg)](https://github.com/huyntcua/acp-quota-shield/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-brightgreen.svg)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](package.json)

**Zero-dependency multi-core ACP & OpenAI Codex bridge + Quota Shield** — deterministic, cache-preserving tool-output compression at the source, `PreToolUse` / `PostToolUse` / MCP hooks for Claude Code, OpenAI Codex, and Antigravity (`agy`), lossless `0600` spill-to-disk recall, and cross-core session handoff.

---

## Why This Exists

Running coding agents (`claude`, `codex`, `agy`, `copilot`, `opencode`, `gemini`) on large codebases hits two recurring bottlenecks:

1. **Noisy tool outputs inflate context and trigger costly compactions.**
   Rewriting prior conversation history inside a middlebox HTTP proxy risks prefix cache drift, and built-in `auto-compact` waits until the context window is already full — burning an extra LLM turn and breaking the KV cache. **Quota Shield** compresses repetitive tool outputs **at the source** (before they ever enter model context), keeping prompt prefixes byte-identical so every saved token eliminates a cache write plus every subsequent cache read.
2. **Every coding CLI speaks a different protocol and locks in its own session.**
   `codex app-server` uses custom JSON-RPC thread/turn events, ACP runtimes (`copilot --acp`, `agy acp`, `opencode acp`, `gemini --experimental-acp`) diverge on MCP transport (HTTP vs stdio) and hook schemas, and switching runtimes mid-task usually drops state or wastes an LLM summarization turn.

`acp-quota-shield` solves both in a single, auditable, **zero-dependency** Node.js 22+ package (~114 KB tarball, 31 files).

---

## Architecture

### 1. System Overview

```mermaid
flowchart TB
    subgraph Entry["Entrypoints and Agent Integrations"]
        CLAUDE["Claude Code
PostToolUse (hook)"]
        PRE["Antigravity (agy) & OpenAI Codex
PreToolUse command rewrite (pre-hook)"]
        MCPCLI["MCP Clients (Codex, Cursor, Cline, OpenCode)
Stdio MCP server (mcp)"]
        CLI["CLI & Setup
init · doctor · run · slim · handoff · stats"]
        HOST["Host Apps & Orchestrators
createBridge() Node API"]
    end

    subgraph Shield["Quota Shield (src/shield/)"]
        GATE["Safety & Setup (pre-hook.mjs · setup.mjs)
Bypass viewers, daemons, and high-risk cmds"]
        SLIM["Lossless Tier (slim.mjs)
Tab deltas · reminder dedupe · JSON @table · runs"]
        CRUSH["Strong Tier (crush.mjs)
CI logs · JSON/CSV/SQL tables · single/multi grep · diffs · JVM stacks · HTML"]
        STREAM["Streaming Tier (stream.mjs)
O(1)-RAM >4 MiB log compressor"]
        RECALL["Spill & Recall (recall.mjs · mcp-server.mjs)
Mode-0600 disk spill · realpath-guarded shield_read"]
    end

    subgraph Bridge["Multi-Core Bridge (src/bridge/)"]
        ROUTER["Unified Router (router.mjs · clis.mjs · dirs.mjs)
CLI discovery · stall-proof per-volume FS guard"]
        CODEX["Codex Runtime (codex.mjs)
codex app-server · isolated CODEX_HOME 1-5"]
        ACP["ACP Runtime (acp.mjs · mcp-http.mjs)
Copilot · Antigravity · OpenCode · Gemini · Goose · Zed ACP
Loopback 127.0.0.1 HTTP MCP + stdio bridge"]
        HANDOFF["Zero-LLM Memory Layer (handoff · replay · checkpoint)
Cross-core handoff & mid-session checkpoints"]
    end

    CLAUDE --> SLIM
    PRE --> GATE --> SLIM
    MCPCLI --> RECALL
    CLI --> GATE
    CLI --> SLIM
    HOST --> ROUTER

    SLIM --> CRUSH --> RECALL
    SLIM --> STREAM --> RECALL

    ROUTER --> CODEX
    ROUTER --> ACP
    ROUTER --> HANDOFF
    CODEX -. "inline shield" .-> SLIM
    ACP -. "inline shield" .-> SLIM
```

### 2. Source-Time Compression Data Flow (Why Prompt Cache Stays Intact)

```mermaid
flowchart LR
    RAW["Tool / Shell Output
(before entering context)"] --> CHECK{"Viewer or
High-Risk Cmd?"}
    CHECK -- "Yes (cat, sed -n, rm -rf...)" --> PASS["Pass Through Verbatim
(never modified or auto-allowed)"]
    CHECK -- "No" --> SIZE{"Output Size?"}
    SIZE -- "<= 4 MiB" --> LOSS["Lossless Tier (slim.mjs)
Tab deltas · JSON @table · runs"]
    LOSS --> STRONG{"Strong mode &
worth crushing?"}
    STRONG -- "No" --> MODEL
    STRONG -- "Yes" --> CRUSH2["Strong Crush (crush.mjs)
Keep errors, outliers, 100% diff +/-"]
    SIZE -- "> 4 MiB" --> STRM["StreamCompressor (stream.mjs)
O(1)-RAM line scanner"]
    CRUSH2 --> SPILL["Write Lossless Spill First
(mode 0600, auto-pruned)"]
    STRM --> SPILL
    SPILL --> MODEL["Compact View + Spill Path
Appended to Model Context
(KV Prompt Cache Intact)"]
    MODEL -. "on demand only" .-> READ["shield_read (recall.mjs)
Exact line slice or grep"]
```

---

## Reproducible Benchmark Results

Measured locally with `npm run bench:check` (Node.js 22+, **0 LLM calls**, enforcing 100% lossless roundtrip assertions, critical-signal preservation, and spill-to-disk slice/grep recall on every run):

| Workload | Raw chars | Lossless | Strong | Strong savings | Time |
|---|---:|---:|---:|---:|---:|
| CI test log (1,150 lines + error) | 84,246 | 84,246 | 631 | **99.3%** | 37.3 ms |
| JSON API array (250 PR objects) | 57,581 | 19,620 | 1,220 | **97.9%** | 9.5 ms |
| CSV metrics (300 rows + anomaly) | 13,262 | 13,262 | 799 | **94.0%** | 6.7 ms |
| HTML docs page (~33 KB) | 33,217 | 33,217 | 3,319 | **90.0%** | 7.0 ms |
| Grep output (350 hits / 14 files) | 30,294 | 30,294 | 2,151 | **92.9%** | 2.5 ms |
| Single-file grep (120 hits) | 8,363 | 8,363 | 1,523 | **81.8%** | 0.9 ms |
| Unified git diff (6 files + context) | 5,897 | 5,897 | 2,406 | **59.2%** | 1.1 ms |
| Browser Tab Context (12 turns) | 9,627 | 2,510 | 2,836 | **70.5%** | 2.0 ms |
| **Total (8 workloads)** | **242,487** | **197,409 (-18.6%)** | **14,885** | **93.9% (~116,077 tokens)** | **66.9 ms** |

### Safety & Fidelity Guarantees (Enforced by 44 Offline Tests)
- **Viewer commands stay exact**: `cat`, `sed -n`, `head`, `tail`, `nl`, and `Read`/`Edit`/`Write` tools are never modified so agents always edit exact source code. Heredoc writes (`cat > file <<EOF`) and in-place edits (`sed -i`) do not block compression of downstream `rg`/`git diff` output.
- **Spill before emit**: strong compression always writes the full lossless output to disk first (mode `0600`, lines wrapped at 2,000 chars for safe slicing); if writing fails, original output is returned unmodified.
- **Zero-loss diff changes**: context-trimmed diffs retain **100% of `+`/`-` change lines** and `@@` hunk headers alongside the exact spill path.
- **No silent risk bypass**: `pre-hook` never wraps or auto-allows destructive/high-risk commands (`rm -rf`, `sudo`, `git push --force`, `git reset --hard`, `DROP TABLE`, `kubectl delete`, `terraform destroy`, `curl | sh`, etc.) or daemon/interactive sessions.

---

## Comparison: `acp-quota-shield` vs Headroom vs Auto-Compact

Below is a direct architectural and metric comparison against **[Headroom](https://github.com/headroomlabs-ai/headroom)** (open-source local compression proxy & SDK) and provider-native **Auto-Compact**. `acp-quota-shield` numbers are directly measured via `npm run bench:check`; Headroom figures cite their published documentation and benchmarks.

| Dimension | `acp-quota-shield` | Headroom (`headroomlabs-ai/headroom`) | Provider Auto-Compact |
|---|---|---|---|
| **Interception layer** | **At the source**: `PostToolUse` (Claude), `PreToolUse` command rewrite (Antigravity / Codex), `mcp` stdio, CLI `run` | **Local HTTP proxy** (`ANTHROPIC_BASE_URL` / `headroom wrap`) + Python/TS SDK & MCP | **End of context window** (rewrites conversation history via LLM call) |
| **Prompt cache (KV cache)** | **100% immutable prefix by design** — prior turns are never rewritten | Uses `CacheAligner` to stabilize prefixes on rewritten history; proxy edge cases can still shift cache ratios | **Breaks prompt cache** — next turn must re-write the new summary prefix |
| **Subscription / OAuth CLI support** | **Native** — works directly with Claude Code, `codex app-server`, `agy acp`, Copilot without overriding API base URLs | Strongest on API-key / custom `BASE_URL` HTTP traffic; OAuth/proprietary CLI transports need workarounds | Native per provider |
| **Runtime & footprint** | **0 runtime dependencies**, Node.js ≥ 22, ~114 KB tarball (31 files), no background proxy required | Python/pip dependency stack + local proxy daemon (`headroom proxy`) | Provider-managed |
| **Local compression latency** | **~0.9–37 ms** per workload (**66.9 ms** total for 242 KB across 8 workloads) | **0.2–2 ms** micro-benchmarks (JSON SDK); **15–50 ms** median full proxy pipeline overhead *(published)* | Multi-second LLM summarization round-trip |
| **Structured / log savings** | **90.0–99.3%** measured on CI logs, JSON arrays, CSV tables, HTML docs (**93.9%** combined) | **45–95%** on JSON arrays/logs; **20–40%** typical coding tasks *(published)* | Variable (lossy summary) |
| **`grep` & `git diff` handling** | **81.8–92.9%** on single & multi-file `grep`; **59.2%** on context-heavy diffs keeping 100% `+`/`-` lines | Docs note source code & grep outputs are frequently passed through unchanged | Summarized away when compacted |
| **Built-in `Read` & mid-session history pruning** | Skips file viewers by design; supports **cache-friendly checkpoint observation masking** mid-session (`checkpoint.mjs`) and on cross-core handoff (`replay.mjs`) with 0 LLM tokens | **Broader proxy coverage**: sees all HTTP messages (including `Read`) and trims old turns via rolling window | Compacts full history once window fills |
| **Lossless recall** | `0600` spill file + `realpath`-guarded `shield_read` (slice & grep); 100% lossless tier for JSON/tabs/runs | CCR (Compress-Cache-Retrieve) local store with on-demand retrieval markers | Not reversible |
| **Multi-core ACP / Codex bridge & handoff** | **Built-in** (`codex app-server` profiles 1–5, ACP HTTP/stdio MCP bridge, cross-core handoff without LLM calls) | Not included | Not included |

### When to Choose Which
- **Pick `acp-quota-shield`** when you want **zero dependencies**, **strict prompt-cache preservation** with no HTTP middlebox, **subscription CLI compatibility** (Claude Code, Codex, Antigravity, Copilot), strong **`grep`/`diff`/CI-log/Browser-tab** compression, or a **multi-core ACP/Codex bridge with lossless session handoff**.
- **Pick Headroom** when you run **API-key HTTP workloads** (or LangChain/RAG apps) and want a proxy that can also compress built-in `Read`/RAG payloads and apply **mid-session rolling-window pruning** across older turns.
- **Auto-Compact** is complementary to both — Quota Shield delays hitting the context limit so auto-compact fires far less often.

---

## Quick Start

Requires **Node.js 22+**. Zero runtime dependencies (`npm install` is not required to run from source).

```bash
git clone https://github.com/huyntcua/acp-quota-shield.git
cd acp-quota-shield
npm test
npm run bench:check

# One-command hook setup for Claude Code, OpenAI Codex, and Antigravity (`agy`)
node bin/acp-quota-shield.mjs init --client all --dry-run
node bin/acp-quota-shield.mjs init --client all

# Run offline health diagnostics (Node version, 0600 spill permissions, safety self-test, hooks)
node bin/acp-quota-shield.mjs doctor

# View cumulative savings as a terminal table
node bin/acp-quota-shield.mjs stats --file /path/to/stats.json --pretty
```

### 1. Automatic `PreToolUse` Compression Hook (Antigravity `agy` & OpenAI Codex)

Automatically wraps eligible shell commands through `acp-quota-shield run --strong --shell-b64 <base64>` **before execution**, preserving non-zero exit codes, quotes, pipes, and prompt caches while leaving file viewers, daemons, and high-risk commands untouched.

**Antigravity CLI (`.agents/hooks.json`):**

```json
{
  "quota-shield": {
    "PreToolUse": [
      {
        "matcher": "run_command",
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/acp-quota-shield/bin/acp-quota-shield.mjs pre-hook --client agy --strong --spill-dir /tmp/quota-shield-spill"
          }
        ]
      }
    ]
  }
}
```

**OpenAI Codex CLI (`.codex/hooks.json`):**

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/acp-quota-shield/bin/acp-quota-shield.mjs pre-hook --client codex --strong --spill-dir /tmp/quota-shield-spill"
          }
        ]
      }
    ]
  }
}
```

### 2. Drop-In Claude Code `PostToolUse` Hook

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Bash|mcp__.*",
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/acp-quota-shield/bin/acp-quota-shield.mjs hook --strong"
          }
        ]
      }
    ]
  }
}
```

### 3. Standalone MCP Server (`shield_exec`, `shield_compress`, `shield_read`, `shield_stats`)

Works with Codex CLI, Claude Code, OpenCode, Cline, Cursor, or any MCP stdio client:

```toml
# ~/.codex/config.toml
[mcp_servers.quota_shield]
command = "node"
args = ["/path/to/acp-quota-shield/bin/acp-quota-shield.mjs", "mcp", "--strong"]
```

Pass `--no-exec` to expose compression, recall, and stats tools without shell execution.

### 4. Wrap Any Command, Pipe Output, or Convert Cross-Core Handoffs

```bash
# Run a noisy test suite with Quota Shield + preserve exact exit code
node bin/acp-quota-shield.mjs run --strong --stats -- npm test

# Pipe arbitrary output from stdin
curl -s https://api.github.com/repos/openai/codex/issues | \
  node bin/acp-quota-shield.mjs slim --strong --tool mcp__github__list_issues --stats

# Detect installed Codex, Claude, Copilot, Antigravity, OpenCode, Gemini CLIs
node bin/acp-quota-shield.mjs detect

# Convert a portable JSONL transcript to OpenAI Codex `thread/inject_items` format
node bin/acp-quota-shield.mjs handoff --from claude --to codex --in session.jsonl --format codex --mask

# Bridge a stdio-only MCP client to a loopback/HTTPS HTTP MCP server
node bin/acp-quota-shield.mjs mcp-bridge http://127.0.0.1:8787/mcp/<token>
```

---

## Programmatic API

### Unified Multi-Core Bridge (`Codex` + `ACP` + `Quota Shield`)

```js
import { createBridge, createPromptQueue } from 'acp-quota-shield';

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
  if (event.type === 'result') console.log(event.result);
}

console.log('Quota Shield savings:', bridge.stats('all').total);
```

### PreToolUse Hook API & Cross-Core Handoff

```js
import { handlePreToolUse, shouldWrapCommand, replayItems, codexItems, claudeLines } from 'acp-quota-shield';
```

See [docs/CODEX_INTEGRATION.md](docs/CODEX_INTEGRATION.md) for complete Codex CLI, Antigravity `hooks.json`, multi-profile `codex app-server`, custom ACP adapter, and GitHub Actions Codex PR review recipes.

---

## Security & Operational Design

- **Loopback-only HTTP MCP server**: binds strictly to `127.0.0.1` with a 144-bit random route token; `mcp-bridge` refuses non-loopback plain HTTP URLs.
- **Strict tool permission verification**: ACP bridge never auto-approves based on free-form titles; it requires exact registered server identity, tool name, non-exec kind, and strict JSON Schema argument validation.
- **Symlink-safe workspace boundary checks**: `acceptEdits` resolves real paths (and detects broken symlinks via `lstat`) so path traversal cannot escape `cwd`.
- **Stall-proof filesystem guards (`src/bridge/dirs.mjs`)**: isolates per-volume concurrency and awake-clock timeouts so unresponsive external/network mounts fail fast instead of hanging the host.
- **Spill-file isolation (`src/shield/recall.mjs`)**: spill files are written with mode `0600`, auto-pruned by age/count/bytes, and `shield_read` enforces `realpath` containment inside `spillDir`.
- **Safe `PreToolUse` command rewriting (`src/shield/pre-hook.mjs`)**: base64-encodes wrapped commands to prevent shell-quoting bugs or injection, and fails open without rewriting or auto-allowing high-risk/destructive commands.

See [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

---

## Roadmap

- [x] Native `CSV` vs `grep` disambiguation when column 1 contains ISO-8601 timestamps (`v1.0.1`)
- [x] Single-file `grep`, context-heavy & single-hunk `git diff` trimming, and heredoc/`sed -i` `isViewer` precision (`#7`)
- [x] Automatic `PreToolUse` command-rewriting hook (`pre-hook`) for Antigravity (`agy`) and OpenAI Codex CLI (`#8`)
- [x] One-command `init` hook installer, offline `doctor` diagnostics, and `stats --pretty` terminal table (`#10`, `v1.1.0`)
- [x] Constant-memory streaming compressor for very large (`> 4–16+ MiB`) build logs (`#11`)
- [x] SQL pipe/dashed table compression and JVM/Spring/Tomcat/Android stack frame folding (`#12`)
- [x] Tested ACP adapter profiles for Goose (`goose acp`) and Zed ACP agents (`claude-code-acp`, `codex-acp`) (`#14`, `v1.2.0`)
- [x] Cache-friendly mid-session checkpoint & rolling observation masking at the bridge layer (`#15`, `v1.2.0`)
- [ ] Publish to npm under `acp-quota-shield` (`#2`)

---

## Contributing & License

Contributions, bug reports, and new ACP adapter tests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

Licensed under the [MIT License](LICENSE).
