# Track estimated token savings

Quota Shield records how much text it sees and how much it removes. Reports estimate the tokens in that text before and after compression. Collection stays local and requires no API key.

## Enable collection

Run the examples from the root of a Quota Shield checkout with Node.js 22 or later. Create the parent directory first and use an absolute stats file path so hooks can write there from any working directory.

```sh
stats_dir="$HOME/.local/state/acp-quota-shield"
mkdir -p "$stats_dir"
```

### Coding agent hooks

Set `project_dir` to the absolute path of the project where the coding agent runs. Install or update its Quota Shield hook, then run a supported tool through the agent to populate the report.

```sh
project_dir="/absolute/path/to/your/project"
node bin/acp-quota-shield.mjs init --client claude --cwd "$project_dir" \
  --stats-file "$stats_dir/claude.json"
node bin/acp-quota-shield.mjs stats --file "$stats_dir/claude.json" --pretty
```

Use `--client codex` or `--client agy` to configure the corresponding client and give each client its own file. Add `--dry-run` to preview changes or `--scope user` to install for your user account instead of a single project.

### Standalone CLI

This example generates a noisy synthetic log, compresses it, and prints the saved-token estimate.

```sh
node -e 'for (let i = 0; i < 600; i++) console.log("2026-01-01T00:00:00Z INFO test case", i, "passed"); console.log("ERROR: expected 200, got 503")' | \
  node bin/acp-quota-shield.mjs slim --strong --command 'npm test' \
    --stats-file "$stats_dir/cli.json"
node bin/acp-quota-shield.mjs stats --file "$stats_dir/cli.json" --range 7d --pretty
```

To track a wrapped command, pass the same flag to `run` before the `--` separator. Use `--bot-id <id>` to group wrapped commands under a common ID.

### MCP

Add `--stats-file` followed by an absolute file path to the Quota Shield server's argument list, alongside any existing options. Call `shield_stats` with `{}` for cumulative totals. With no stats file configured, the server keeps counters in memory for its lifetime. Use a separate stats file for each concurrently running server. Concurrent processes writing the same file can overwrite each other's updates.

## Read the report

The terminal report shows estimated token counts before and after compression, the number and percentage saved, and a per-agent or per-session savings table. The `Saved%` column in that table measures character savings.

Omit `--pretty` to get JSON with `total` and `byBot` sections. Each section's counters include `tokensBefore`, `tokensAfter`, and `tokensSaved`. The `tokens` field remains an alias for `tokensSaved`. The MCP tool returns the same fields for the total. Existing stats files can be read directly.

The CLI defaults to `--range all` for all retained data. The `24h`, `7d`, and `30d` options use local calendar days and include today. Since the file stores one bucket per day, `24h` selects today.

The estimate uses 0.6 tokens per character for browser tab context and 0.51 for other tool text. The totals cover the text Quota Shield records. Provider token usage, prompt caching, and subsequent recall calls are outside the estimate. If the report is empty, check that the producer and reader use the same path, that the parent directory exists, and that a supported tool ran after collection was enabled.

## Keep test output short at the source

Run `npm run test:summary` in the Quota Shield checkout to see the suite status, counts, and up to three failure messages. To keep the complete TAP report for follow-up, write it to a separate file from the same run:

```sh
mkdir -p tmp
node --test \
  --test-reporter=./benchmarks/concise-test-reporter.mjs --test-reporter-destination=stdout \
  --test-reporter=tap --test-reporter-destination=tmp/quota-shield-test.tap \
  'test/*.test.mjs'
```

Node preserves the test exit code. Search the TAP report for a failing test name or diagnostic when you need more detail. The reporter controls how much text the test runner returns to the agent. To measure its impact on model input, compare complete sessions and include any follow-up reads.
