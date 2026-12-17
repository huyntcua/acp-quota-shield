// acp-quota-shield public API
// Combines Quota Shield (deterministic, cache-preserving tool-output compression)
// and Multi-Core ACP / Codex Bridge (codex app-server, ACP runtimes, MCP bridge,
// and lossless cross-core session handoff & cold replay).

export {
  Slimmer,
  SLIM_MATCHER,
  REFRESH_EVERY,
  TOKENS_PER_CHAR,
  KINDS,
  parseTabs,
  applyTabDelta,
  compactJson,
  expandJson,
  collapseRuns,
  expandRuns,
  dedupeLines,
  expandRefs,
  withTotals,
} from './shield/slim.mjs';

export {
  crush,
  isViewer,
  readJson,
  relayJson,
  wrapLong,
  htmlToText,
  splitCsv,
  severityOf,
  templateOf,
  formOf,
  stripJsonSpace,
  CRUSH_MIN,
  TINY_MIN,
  LONG_LINE,
  NOTE_MARK,
} from './shield/crush.mjs';

export { readSpillSlice, grepSpill, listSpillFiles } from './shield/recall.mjs';
export { StreamCompressor, compressStream, STREAM_THRESHOLD } from './shield/stream.mjs';
export { SHIELD_MCP_TOOLS, createShieldMcpHandler, serveShieldMcpStdio } from './shield/mcp-server.mjs';
export { shellQuote, shouldWrapCommand, wrapShellCommand, detectPreHookClient, handlePreToolUse } from './shield/pre-hook.mjs';
export {
  SUPPORTED_CLIENTS,
  resolveClientConfigPath,
  hasShieldHook,
  installHooks,
  uninstallHooks,
  inspectHooks,
  runDoctor,
  formatDoctorReport,
  formatStatsReport,
} from './shield/setup.mjs';

export { toToolJsonSchema, validateToolArgs } from './bridge/schema.mjs';
export { externalVolumeOf, isMac, isWin, isLinux } from './bridge/platform.mjs';
export { guarded, DiskStall, isStall, isStalled, resetGates, volumeOf, QUICK_MS, UI_MS, TURN_MS } from './bridge/dirs.mjs';
export { CLI_SPECS, findCli, missingCli, setCliPaths, cliPathOverride, parseVersion, olderThan, cliVersion, detectInstalledClis } from './bridge/clis.mjs';
export { mcpToolSpecs, runBridgeTool, mcpRpc, bridgeMcpServer, stdioBridgeServer, STDIO_HTTP_BRIDGE_CODE } from './bridge/mcp-http.mjs';
export { webInput, webResult } from './bridge/codex-web.mjs';
export { codexQuery, codexHome, validCodexProfile, findCodex, CODEX_MISSING, codexEnv, codexPolicy, toolSpecs, callTool } from './bridge/codex.mjs';
export { acpQuery, acpAccount, ACP_CORES, findAcp, missingAcp, acpModelId, bridgeToolName, toolOf, resultOf, pickMode, normalizeAcpUsage, acpFileHint } from './bridge/acp.mjs';
export { clipHistory, HANDOFF_CHARS, CORE_LABEL, readBack, missedBy, who, handoffText, handoffNote } from './bridge/handoff.mjs';
export { olderLines, pathsOf, pathLines, olderNote, OLDER_TIERS, PATHS_CHARS } from './bridge/older.mjs';
export { REFERENCE_TOOLS, MIN_RESULT_LENGTH, resultProof, detailProblem, resultPage } from './bridge/replay-result.mjs';
export { replayItems, codexItems, claudeLines, lastUuid, REPLAY_CHARS, MASK_KEEP } from './bridge/replay.mjs';
export { compactCheckpoint, createCheckpointTracker, DEFAULT_CHECKPOINT_CHARS, DEFAULT_CHECKPOINT_TOOLS } from './bridge/checkpoint.mjs';
export { createBridge, createPromptQueue } from './bridge/router.mjs';
