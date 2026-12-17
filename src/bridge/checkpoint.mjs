// Cache-friendly mid-session checkpoint & rolling observation masking for long bridge sessions.
//
// Why checkpoint-based instead of mutating history on every turn?
//   Mutating earlier messages on every single turn breaks provider KV prompt caches.
//   Instead, `CheckpointTracker` leaves the active session untouched while within
//   budget, then triggers a single deterministic observation-masked checkpoint
//   (0 LLM tokens) once accumulated characters or unmasked tool outputs exceed the
//   configured threshold — preserving 100% of errors, the latest `keep` tool
//   results, and a touched-file path index across `codex`, `claude`, or `text`.

import { handoffNote, handoffText } from './handoff.mjs';
import { claudeLines, codexItems, MASK_KEEP, REPLAY_CHARS, replayItems } from './replay.mjs';

export const DEFAULT_CHECKPOINT_CHARS = 120_000;
export const DEFAULT_CHECKPOINT_TOOLS = 18;

function entrySize(e) {
  if (!e || typeof e !== 'object') return 0;
  if (e.kind === 'tool') {
    const inp = typeof e.input === 'string' ? e.input.length : JSON.stringify(e.input || {}).length;
    const out = typeof e.result === 'string' ? e.result.length : JSON.stringify(e.result || '').length;
    return inp + out;
  }
  return typeof e.text === 'string' ? e.text.length : 0;
}

/**
 * Produce a deterministic, observation-masked checkpoint payload from a session ledger
 * without spending an LLM summarization turn.
 */
export function compactCheckpoint(
  entries,
  {
    core = 'codex',
    format = 'codex',
    keep = MASK_KEEP,
    limit = REPLAY_CHARS,
    user = 'User',
    sessionId = 'checkpoint-session',
    cwd = process.cwd(),
    model = 'claude-sonnet',
    full = new Map(),
    referenceChat = undefined,
  } = {},
) {
  const list = Array.isArray(entries) ? entries : [];
  const rawChars = list.reduce((sum, e) => sum + entrySize(e), 0);
  const totalTools = list.filter((e) => e?.kind === 'tool').length;
  const errorTools = list.filter((e) => e?.kind === 'tool' && e.isError).length;

  const rep = replayItems(list, { user, limit, full, mask: true, keep, referenceChat });
  const maskedTools = Math.max(0, rep.tools - Math.min(rep.tools, keep) - errorTools);

  let payload;
  let compactChars = rep.chars;
  if (format === 'codex') {
    payload = {
      note: handoffNote({ from: core, to: core, resumed: false, native: true }),
      items: codexItems(rep.items),
    };
  } else if (format === 'claude') {
    const lines = claudeLines(rep.items, { sessionId, cwd, model });
    payload = {
      note: handoffNote({ from: core, to: core, resumed: false, native: true }),
      lines,
    };
  } else {
    const h = handoffText(list, { user, limit: Math.min(limit, REPLAY_CHARS) });
    const text = handoffNote({ from: core, to: core, resumed: false, body: h.text });
    payload = { text };
    compactChars = text.length;
  }

  const savedChars = Math.max(0, rawChars - compactChars);
  const reductionPct = rawChars > 0 ? +((savedChars / rawChars) * 100).toFixed(1) : 0;

  return {
    format,
    payload,
    stats: {
      rawChars,
      compactChars,
      savedChars,
      reductionPct,
      totalEntries: list.length,
      totalTools,
      replayedTools: rep.tools,
      maskedTools,
      preservedErrors: errorTools,
      olderCount: rep.older,
    },
  };
}

/**
 * Tracks a live multi-turn bridge session and signals when a cache-friendly
 * observation-masked checkpoint should be taken.
 */
export function createCheckpointTracker({
  core = 'codex',
  maxChars = DEFAULT_CHECKPOINT_CHARS,
  maxUnmaskedTools = DEFAULT_CHECKPOINT_TOOLS,
  keep = MASK_KEEP,
  limit = REPLAY_CHARS,
  user = 'User',
} = {}) {
  const entries = [];
  let seq = 0;
  let charsSinceCheckpoint = 0;
  let toolsSinceCheckpoint = 0;
  let checkpoints = 0;

  function record(entry) {
    const item = {
      ts: Date.now(),
      core,
      ...entry,
      seq: Number.isInteger(entry?.seq) ? entry.seq : ++seq,
    };
    if (item.seq > seq) seq = item.seq;
    entries.push(item);
    charsSinceCheckpoint += entrySize(item);
    if (item.kind === 'tool' && !item.isError) toolsSinceCheckpoint++;
    return item;
  }

  function status() {
    const shouldCheckpoint = charsSinceCheckpoint >= maxChars || toolsSinceCheckpoint >= maxUnmaskedTools;
    return {
      entries: entries.length,
      charsSinceCheckpoint,
      toolsSinceCheckpoint,
      maxChars,
      maxUnmaskedTools,
      checkpoints,
      shouldCheckpoint,
    };
  }

  function checkpoint({ format = core === 'claude' ? 'claude' : core === 'codex' ? 'codex' : 'text', ...opts } = {}) {
    const res = compactCheckpoint(entries, { core, format, keep, limit, user, ...opts });
    checkpoints++;
    charsSinceCheckpoint = res.stats.compactChars;
    toolsSinceCheckpoint = Math.min(toolsSinceCheckpoint, keep);
    return { ...res, checkpointNumber: checkpoints };
  }

  return {
    record,
    status,
    checkpoint,
    entries: () => [...entries],
  };
}
