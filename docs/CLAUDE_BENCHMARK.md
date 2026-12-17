# Claude Code hook benchmark

`npm run bench:claude` runs the local Bash `PostToolUse` hook with four synthetic results. It records stdout and stderr character counts. It does not launch Claude Code or contact a provider. It checks that the log and grep summaries retain their error markers and that their spills match the input exactly. A small result and a file viewer serve as unchanged controls.

With an Anthropic API key and an immutable model ID, you can measure model-specific input estimates for the same fixtures.

```sh
npm run bench:claude -- --model <model-id>
```

Set `ANTHROPIC_API_KEY` in the environment before running the optional measurement. This sends eight requests containing only generated fixtures to the [Anthropic token-counting endpoint](https://platform.claude.com/docs/en/build-with-claude/token-counting). It generates no model replies. Each pair uses an identical request envelope with a single Bash call, swapping only the returned output. The measured request excludes Claude Code's private session context and any later recall calls.

The primary metric is `(sum of raw input tokens - sum of shielded input tokens) / sum of raw input tokens` over all four fixtures. The hypothesis is a positive reduction with every preservation and control assertion passing. Report the numbered model version and each pair, including controls. Run one paired pass, alternating request order, and treat any missing pair as an incomplete run. These deterministic fixtures are a regression sample, so report descriptive differences without statistical significance or a claim about actual Claude Code usage, cost, cache hits, or subscription quota.
