# Contributing to codex-acp-shield

Thank you for your interest in contributing to `codex-acp-shield`!

## Guiding Principles

1. **Zero external runtime dependencies**: Keep `dependencies` empty in `package.json` and rely on Node.js 22+ standard library modules.
2. **Deterministic & cache-preserving**: Quota Shield must never invoke an LLM to compress tool output and must never mutate file-viewing outputs (`cat`, `sed`, `Read`, etc.) needed for exact code edits.
3. **Lossless safety first**: Strong compression must write the full output to disk *before* returning a shortened summary; if disk write fails, return the original output.
4. **Protocol fidelity**: Changes to Codex (`src/bridge/codex.mjs`) or ACP (`src/bridge/acp.mjs`) adapters must include fake-protocol tests verifying JSON-RPC wire behavior.

## Local Development

```bash
# Syntax check
npm run check:syntax

# Run the full offline test suite (no network or API keys required)
npm test

# Run the reproducible Quota Shield benchmark and assertions
npm run bench:check
```

## Pull Request Checklist

- All existing and new tests pass via `npm test`.
- `npm run bench:check` passes without regressing lossless roundtrip or spill recall guarantees.
- No secrets, personal paths, or live API keys are committed.
- Update `CHANGELOG.md` and `README.md` if you add a CLI subcommand, ACP adapter, or compression strategy.

## Community Standards

Please follow our [Code of Conduct](CODE_OF_CONDUCT.md) in all issues, pull requests, and discussions.
