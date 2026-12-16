# Codex CLI & ACP Integration Guide

This guide covers practical recipes for pairing `codex-acp-shield` with OpenAI Codex CLI, Claude Code, and ACP-compatible agents (GitHub Copilot CLI, Antigravity CLI, OpenCode, Gemini CLI).

---

## 1. Using Quota Shield as an MCP Server in OpenAI Codex CLI

Add the following block to `~/.codex/config.toml` (replace `/path/to/codex-acp-shield` with your local clone path):

```toml
[mcp_servers.quota_shield]
command = "node"
args = [
  "/path/to/codex-acp-shield/bin/codex-acp-shield.mjs",
  "mcp",
  "--strong",
  "--spill-dir",
  "/tmp/quota-shield-spill"
]
```

Once registered, Codex gains four deterministic tools:

| Tool | Purpose |
| --- | --- |
| `shield_exec` | Run noisy test/build/lint commands and compress output at the source while spilling lossless copies to disk |
| `shield_compress` | Compress arbitrary JSON/CSV/HTML/log/diff text without invoking an LLM |
| `shield_read` | Read exact 1-based line ranges or grep matches from spill files safely inside `spillDir` |
| `shield_stats` | Inspect cumulative characters and estimated tokens saved |

To disable shell execution and expose compression/recall tools only, append `--no-exec` to `args`.

---

## 2. Driving `codex app-server` Programmatically with Multi-Profile Isolation

`src/bridge/codex.mjs` spawns `codex app-server` with an isolated `CODEX_HOME` (profiles `1..5`) so host orchestrators do not collide with your interactive `~/.codex` configuration or ambient `OPENAI_*` environment variables:

```js
import { codexQuery, codexHome, createPromptQueue, Slimmer } from 'codex-acp-shield';

const slimmer = new Slimmer({ dir: '/tmp/quota-shield-spill' });
const queue = createPromptQueue();
queue.push('Run `npm test` and fix any failing assertion.');
queue.close();

const stream = codexQuery({
  prompt: queue.iterable,
  options: {
    cwd: process.cwd(),
    home: codexHome(1),
    model: 'gpt-5-codex',
    permissionMode: 'acceptEdits',
    slimmer,
    canUseTool: async (name, input) => {
      // Review non-edit commands before granting execution
      return name === 'Bash' && /^npm test\b/.test(input.command)
        ? { behavior: 'allow' }
        : { behavior: 'deny' };
    },
  },
});

for await (const event of stream) {
  if (event.type === 'stream_event' && event.event.delta?.text) {
    process.stdout.write(event.event.delta.text);
  }
}
```

### Permission Modes Mapped to Codex

| Mode | Codex `approvalPolicy` | Codex `sandboxPolicy` | Host behavior |
| --- | --- | --- | --- |
| `plan` | `never` | `readOnly` | Read-only planning |
| `default` | `untrusted` | `readOnly` | Prompt on all non-read-only commands and edits |
| `acceptEdits` | `untrusted` | `readOnly` | Auto-approve file edits strictly inside `cwd` (symlink-checked); prompt on commands |
| `auto` | `on-request` | `workspaceWrite` | Workspace writes allowed; prompt when Codex requests escalation |
| `bypassPermissions` | `untrusted` | `dangerFullAccess` | Auto-approve via `guard()`, except `level: 'red'` commands which still prompt |

---

## 3. Bridging ACP Agents (Copilot CLI, Antigravity, OpenCode, Gemini)

ACP agents differ in how they accept MCP servers:
- Agents advertising `agentCapabilities.mcpCapabilities.http = true` (such as GitHub Copilot CLI) connect directly to the loopback `127.0.0.1` authenticated HTTP MCP server.
- Agents without native HTTP MCP transport automatically receive an inline stdio-to-HTTP bridge (`stdioBridgeServer`), keeping tool execution and schema validation centralized in the host process.

To connect a custom ACP agent binary:

```js
import { createBridge, createPromptQueue } from 'codex-acp-shield';

const bridge = createBridge({ spillDir: '/tmp/quota-shield-spill' });
const q = createPromptQueue();
q.push('Inspect src/shield/recall.mjs for path traversal edge cases.');
q.close();

const session = bridge.open({
  core: 'custom-agent',
  prompt: q.iterable,
  options: {
    cwd: process.cwd(),
    acp: { name: 'MyACPAgent', command: '/usr/local/bin/my-acp-cli', args: ['--acp'] },
    permissionMode: 'plan',
  },
});

for await (const event of session) {
  if (event.type === 'result') console.log(event.result);
}
```

---

## 4. Cross-Core Session Handoff (Claude <-> Codex <-> ACP)

When switching runtimes mid-task (for example, failing over from Claude Code to Codex after a rate limit), avoid spending an extra model turn summarizing history:

```bash
# Produce native Codex `thread/inject_items` payload with observation masking
codex-acp-shield handoff \
  --from claude \
  --to codex \
  --in transcript.jsonl \
  --format codex \
  --mask
```

Older successful tool outputs beyond the latest 5 (`MASK_KEEP`) are compressed to head + tail previews while preserving errors verbatim and appending a touched-file path index.

---

## 5. Automated Codex PR Reviews in GitHub Actions

This repository ships [`.github/workflows/codex-review.yml`](../.github/workflows/codex-review.yml) using `openai/codex-action@v1` in read-only sandbox mode. Configure `OPENAI_API_KEY` in repository **Settings → Secrets and variables → Actions** to enable automated Codex review comments on every pull request.
