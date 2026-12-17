# Changelog

All notable changes to `acp-quota-shield` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
