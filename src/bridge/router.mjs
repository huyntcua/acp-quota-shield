// Unified multi-core bridge facade combining Codex (`codex app-server`),
// ACP agents (Copilot, Antigravity, OpenCode, Gemini, custom ACP CLIs),
// Quota Shield tool-output compression, and deterministic cross-core handoff.
import crypto from 'node:crypto';
import { codexQuery } from './codex.mjs';
import { acpQuery, ACP_CORES } from './acp.mjs';
import { handoffNote, handoffText, missedBy } from './handoff.mjs';
import { codexItems, replayItems } from './replay.mjs';
import { compactCheckpoint, createCheckpointTracker } from './checkpoint.mjs';
import { Slimmer } from '../shield/slim.mjs';

export function createPromptQueue() {
  const queue = [];
  let wake = null;
  let closed = false;

  const push = (content, { uuid = crypto.randomUUID(), clientComposed = true } = {}) => {
    if (closed) throw new Error('Prompt queue is closed.');
    queue.push({ uuid, client_composed: clientComposed, message: { role: 'user', content } });
    wake?.();
    return uuid;
  };

  const close = () => {
    closed = true;
    wake?.();
  };

  const iterable = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queue.length) yield queue.shift();
        if (closed) return;
        await new Promise((r) => { wake = r; });
        wake = null;
      }
    },
  };

  return { push, close, iterable };
}

/**
 * Create a unified multi-core bridge instance with built-in Quota Shield.
 */
export function createBridge({
  spillDir = null,
  statsFile = null,
  strongShield = true,
  slimmer = new Slimmer({ dir: spillDir, file: statsFile }),
} = {}) {
  function open({ core = 'codex', prompt, options = {} }) {
    const mergedOptions = {
      ...options,
      core,
      slimmer: options.slimmer === false ? null : options.slimmer || slimmer,
      strongShield: options.strongShield ?? strongShield,
    };
    if (core === 'codex') {
      return codexQuery({ prompt, options: mergedOptions });
    }
    if (ACP_CORES[core] || options.bin || options.acp?.command) {
      return acpQuery({ prompt, options: mergedOptions });
    }
    throw new Error(`Unsupported core "${core}". Use "codex", one of [${Object.keys(ACP_CORES).join(', ')}], or provide options.bin / options.acp.command.`);
  }

  function buildHandoff({ from, to, entries, fromSeq = 0, resumed = false, mask = true, format = 'text', user = 'User' }) {
    const missed = missedBy(to, entries, fromSeq, Infinity, !resumed);
    if (format === 'codex') {
      const rep = replayItems(missed, { user, mask });
      return {
        format: 'codex',
        items: codexItems(rep.items),
        note: handoffNote({ from, to, resumed, native: true }),
        stats: { messages: rep.messages, tools: rep.tools, older: rep.older, chars: rep.chars },
      };
    }
    const h = handoffText(missed, { user });
    return {
      format: 'text',
      text: handoffNote({ from, to, resumed, body: h.text }),
      stats: { messages: h.messages, tools: h.tools, older: h.older, chars: h.text.length },
    };
  }

  return {
    slimmer,
    open,
    buildHandoff,
    compactCheckpoint,
    createCheckpointTracker,
    stats: (range) => slimmer.report(range),
    flush: () => slimmer.flush(),
  };
}
