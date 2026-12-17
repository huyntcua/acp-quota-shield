# Changelog

All notable changes to `acp-quota-shield` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.1] - Unreleased

### Fixed
- Return Claude Code's documented `updatedToolOutput` field when the Bash hook replaces a tool result.
- Apply the selected calendar-day filter to CLI savings reports and count streamed commands once.

### Added
- Synthetic Claude Code hook benchmark with offline character totals and optional model-specific input estimates from Anthropic's token-counting endpoint.
- Report estimated tokens before and after compression and tokens saved through CLI stats, MCP, and the bridge stats API.

## [1.2.0] - 2026-12-17

### Added
- **Goose & Zed ACP Adapter Profiles (`src/bridge/acp.mjs`, `src/bridge/clis.mjs`, `src/bridge/handoff.mjs`, #14 — Closes #3)**:
  - Added tested ACP adapter profiles for **Goose** (`goose acp`), **Zed Claude Code ACP** (`claude-code-acp` / `claude-agent-acp`), and **Zed Codex ACP** (`codex-acp`), including CLI discovery, model prefix normalization, handoff labels, and fake-protocol E2E tests.
- **Cache-Friendly Mid-Session Checkpointing & Rolling Observation Masking (`src/bridge/checkpoint.mjs`, `src/bridge/router.mjs`, #15)**:
  - Added `createCheckpointTracker()` and `compactCheckpoint()` (also exposed on `createBridge()` and subpath export `./checkpoint`) to bound long bridge sessions without per-turn KV-cache invalidation or LLM summarization turns — preserving 100% of error tool calls, the latest `keep` tool outputs, and touched-file path indexes across `codex`, `claude`, and `text` formats.

## [1.1.0] - 2026-12-17

### Added
- **One-Command Setup & Diagnostics (`src/shield/setup.mjs`, CLI `init` / `doctor` / `stats --pretty`, #10)**:
  - `acp-quota-shield init --client claude|codex|agy|all` safely installs or uninstalls Quota Shield hooks across project or user scope with atomic writes, `--dry-run`, and non-destructive JSON merging.
  - `acp-quota-shield doctor` runs offline health checks (Node version, zero-dependency verification, `0600` spill permissions, synthetic compression + risky-command safety self-test, configured hooks, and detected CLIs).
  - `acp-quota-shield stats --file <stats.json> --pretty` renders a readable terminal summary with hit rate, character/token savings, breakdown by kind, and per-agent rankings.
- **Automatic `PreToolUse` Command Rewriting (`src/shield/pre-hook.mjs`, CLI `pre-hook`, #8)**:
  - Drop-in `PreToolUse` hook for **Antigravity CLI (`agy`)** (`overwrite.CommandLine`) and **OpenAI Codex CLI** (`hookSpecificOutput.updatedInput.command`).
  - Uses `--shell-b64` encoding in `run` to avoid shell-quoting bugs or injection while preserving exact non-zero exit codes, flushing `stdout`/`stderr` before exit, and strictly bypassing file viewers, daemons/interactive tools, and destructive/high-risk commands.
- **Constant-Memory Streaming Compressor (`src/shield/stream.mjs`, #11 — Closes #4)**:
  - Automatically switches to streaming mode above `STREAM_THRESHOLD` (4 MiB) in `run --strong` and `slim --strong`, spilling byte-exact `0600` copies to disk while retaining head, tail, errors + stack frames, warnings, and top repetitive log patterns in bounded memory.
- **SQL Tables & JVM Stack Frame Folding (`src/shield/crush.mjs`, #12)**:
  - Recognizes dashed-rule and borderless pipe-delimited SQL outputs (`sqlplus`, `psql`, `mysql`, JDBC dumps) with SQL row-count footers and outlier preservation.
  - Collapses repetitive internal stack frames across JVM/Spring/Tomcat/Hibernate/Netty/Gradle/Android/Coroutines while preserving 100% of application frames and `Caused by:` chains.
- **Single-File Grep, Context-Heavy Diffs & `isViewer` Precision (`src/shield/crush.mjs`, `src/shield/slim.mjs`, #7)**:
  - Added single-file `rg -n`/`grep -n` compression with monotonic line-number validation and timestamp disambiguation, lossless file-grouping for medium multi-file grep (`< 3 KB`), single-hunk lockfile/large diff support, and automatic `ctx = 0` diff context trimming keeping 100% of `+`/`-` change lines (`allChangesKept`).
  - Fixed `isViewer()` false positives on heredoc writes (`cat > file <<EOF`), heredoc body keywords, and in-place `sed -i` / `--in-place` edits.
- **Documentation & Benchmarks (`README.md`, `benchmarks/run.mjs`, #7, #9)**:
  - Expanded benchmark suite to 8 workloads (93.9% strong savings across 242 KB in ~45 ms) and added a transparent architectural & metric comparison against Headroom and provider Auto-Compact.

## [1.0.2] - 2026-12-17

### Changed
- Renamed repository, npm package, CLI binary, and MCP server identifier to **`acp-quota-shield`** to reflect its vendor-neutral multi-core ACP/AI-agent bridge + Quota Shield scope.

## [1.0.1] - 2026-12-17

### Fixed
- **Quota Shield (`src/shield/crush.mjs`)**: Prevent ISO-8601 date-hour prefixes (`YYYY-MM-DDTHH`) in CSV column 1 from being misclassified as `grep` `file:line:` search output, ensuring timestamped metrics CSV tables are summarized with column statistics and outlier preservation.

### Added
- **Documentation (`docs/CODEX_INTEGRATION.md`)**: End-to-end integration guide for Codex CLI MCP config, multi-profile `codex app-server`, custom ACP agents, cross-core handoff, and GitHub Actions Codex PR reviews.

## [1.0.0] - 2026-12-17

### Added
- **Quota Shield (`src/shield/`)**:
  - Cache-preserving, source-time tool-output compression (`Slimmer` + `crush.mjs`) with zero runtime dependencies.
  - Lossless compression tier with roundtrip expanders (`applyTabDelta`, `expandJson`, `expandRuns`, `expandRefs`) for browser tab deltas, repeated `<system-reminder>` blocks, uniform JSON arrays, and duplicate log lines.
  - Strong deterministic compression tier for CI logs, JSON/CSV/TSV/SQL/Markdown tables, diffs, grep output, path trees, HTML pages, configs, and source outlines, writing full lossless copies to disk (mode `0600`) with automatic age/count/size pruning.
  - Safe spill-to-disk recall (`readSpillSlice`, `grepSpill`) with `realpath` directory containment.
  - Standalone MCP stdio server (`shield_exec`, `shield_compress`, `shield_read`, `shield_stats`).
- **Multi-Core ACP & Codex Bridge (`src/bridge/`)**:
  - OpenAI Codex `codex app-server` JSON-RPC bridge (`codexQuery`) with multi-profile `CODEX_HOME` isolation (profiles 1–5), sandbox policy mapping, dynamic tools, symlink-safe edit boundary checks, turn steering, and inline Quota Shield compression.
  - Agent Client Protocol (ACP) JSON-RPC bridge (`acpQuery`, `acpAccount`) supporting Copilot CLI, Antigravity CLI, OpenCode, Gemini CLI, and custom ACP binaries with automatic HTTP MCP vs stdio-to-HTTP MCP adaptation and normalized token usage accounting.
  - Loopback-only authenticated HTTP MCP server (`127.0.0.1`) and inline stdio-to-HTTP bridge (`mcp-http.mjs`) with zero-dependency JSON Schema validation (`schema.mjs`).
  - Deterministic cross-core session handoff (`handoff.mjs`), observation-masked cold replay (`replay.mjs`, `older.mjs`, `replay-result.mjs`), and native serializers for Codex `thread/inject_items` and Claude Code JSONL transcripts.
  - Stall-proof per-volume filesystem guard (`dirs.mjs`, `platform.mjs`) and CLI discovery (`clis.mjs`).
- **CLI & Benchmarks**:
  - Unified CLI (`bin/acp-quota-shield.mjs`) with `slim`, `run`, `hook`, `mcp`, `mcp-bridge`, `detect`, `handoff`, and `stats`.
  - Reproducible benchmark suite (`benchmarks/run.mjs`) verifying compression ratios, latency, lossless roundtrips, and spill recall.
