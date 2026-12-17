# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| 1.x | Yes |

## Security Model

`acp-quota-shield` is designed to mediate between coding agents, local shells, MCP servers, and disk spill files:

- **Loopback MCP Isolation**: `bridgeMcpServer` binds strictly to `127.0.0.1` on an ephemeral port behind a randomly generated route token. `mcp-bridge` refuses plain `http://` URLs targeting non-loopback hosts.
- **No Title-Based Auto-Approval**: In `src/bridge/acp.mjs`, permission requests are never auto-approved based on tool titles or prefixes alone; bridge tools must match structured server identity, registered tool name, non-exec kind, and strict JSON Schema argument validation.
- **Symlink-Safe Workspace Containment**: `acceptEdits` resolves `realpath` (and checks broken symlinks via `lstat`) before auto-approving file edits inside `cwd`.
- **Spill File Containment**: Spill files are created with mode `0600`, automatically pruned, and `readSpillSlice` / `grepSpill` enforce `realpath` containment strictly within `spillDir`.
- **Environment Hygiene**: `codexEnv` strips ambient `CODEX_*`, `CLAUDE_AGENT_SDK_*`, and `OPENAI_*` variables unless `byok: true` is explicitly configured.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, use GitHub's **Private Vulnerability Reporting** ("Security" tab → "Report a vulnerability") on this repository, or email the maintainer via the contact listed on the GitHub profile. Please include:

- Affected file(s) and version
- Minimal reproduction steps or proof-of-concept
- Expected impact

We aim to acknowledge reports within 72 hours and provide a fix or mitigation plan promptly.
