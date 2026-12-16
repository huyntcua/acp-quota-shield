// Native session cold-replay & observation masking for Codex and Claude Code.
// Reconstructs native history formats (`codexItems` for `thread/inject_items`,
// `claudeLines` for Claude JSONL transcripts) directly from a portable host ledger.
import crypto from 'node:crypto';
import { clipHistory as clip, handoffText, readBack } from './handoff.mjs';
import { olderNote } from './older.mjs';
import { detailProblem, MIN_RESULT_LENGTH, REFERENCE_TOOLS } from './replay-result.mjs';

export const REPLAY_CHARS = 100_000;
const MSG = 12_000;
const IMAGES = 4;

const outCap = (k) => (k < 10 ? 20_000 : k < 40 ? 4000 : 600);
const inCap = (k) => (k < 10 ? 12_000 : k < 40 ? 4000 : 600);

// Observation masking (cf. JetBrains arXiv:2508.21433): keep the latest MASK_KEEP
// tool outputs verbatim; trim older successful outputs to head + tail while keeping errors intact.
export const MASK_KEEP = 5;
const MASK_END = 240;
const MASK_IN = 1000;
const ends = (s) => `${s.slice(0, MASK_END)}\n[… ${s.length - 2 * MASK_END} characters not shown …]\n${s.slice(-MASK_END)}`;

const clipArgs = (input, n) => {
  const out = {};
  for (const [k, v] of Object.entries(input || {})) {
    if (typeof v === 'string') out[k] = clip(v, n);
    else {
      const s = JSON.stringify(v) ?? '';
      out[k] = s.length > n ? clip(s, n) : v;
    }
  }
  return out;
};

function itemOf(e, k, o) {
  const stamp = `<app-context>\nNow: ${new Date(e.ts || 0).toISOString().replace('T', ' ').slice(0, 19)}Z\n</app-context>\n\n`;
  const text = clip(e.text || '(no text)', MSG);
  const tool = (name, input, output, error = false) => ({ role: 'tool', id: `cb${e.seq}`, name, input, output, error, core: e.core || 'claude' });
  switch (e.kind) {
    case 'user':
      return { role: 'user', text: `${stamp}${o.quote(e)}${text}${o.fileNote(e)}`, files: e.attachments || [] };
    case 'agent-in':
      return { role: 'user', text: `${stamp}[Message from agent @${e.fromName}]\n${text}` };
    case 'routine':
      return { role: 'user', text: `${stamp}[Routine "${e.name}" — scheduled run]\n${text}` };
    case 'agent-out':
      return tool('mcp__bridge__SendToAgent', { agent: e.toName, message: text }, 'Sent.');
    case 'tool': {
      const detail = o.full.get(e.seq);
      const problem = o.referenceChat ? detailProblem(e, detail, o.referenceChat) : null;
      const full = (e.resultProof && problem ? null : detail) || {};
      const raw = String(full.result ?? e.result ?? '').trim();
      const args = full.input || e.input || {};
      const old = o.mask && k >= o.keep;
      const out = old && !e.isError && raw.length > MIN_RESULT_LENGTH ? ends(raw) : clip(raw, outCap(k));
      const input = clipArgs(args, old ? Math.min(MASK_IN, inCap(k)) : inCap(k));
      if (o.referenceChat && !e.aborted && (e.isError || !old)) {
        const complete =
          typeof full.result === 'string' && full.result.length <= 20_000
            ? full.result
            : typeof e.result === 'string' && e.result.length <= 6000
              ? e.result
              : undefined;
        if (complete !== undefined) {
          const note = JSON.stringify(args) === JSON.stringify(input) ? '' : `\n(Shortened input. Full record: ${readBack(e.seq)})`;
          return tool(e.name, input, complete + note, !!e.isError);
        }
      }
      if (o.referenceChat && old && !e.isError && !e.aborted && REFERENCE_TOOLS.has(e.name) && (full.result ?? e.result ?? '').length > MIN_RESULT_LENGTH) {
        if (problem) o.skipped[problem] = (o.skipped[problem] || 0) + 1;
        else if (JSON.stringify(input) === JSON.stringify(args)) {
          const read = { chat: o.referenceChat, around_seq: e.seq, limit: 1, include_activity: true, result_sha256: e.resultProof.sha256 };
          const command = String(args.command ?? args.pattern ?? e.name).slice(0, 60);
          const anchor = JSON.stringify(full.result.slice(0, 40));
          const reference = `${e.name} OK (${command}). Starts with ${anchor}\nFull output: ReadTranscript ${JSON.stringify(read)}`;
          if (Buffer.byteLength(reference) < Buffer.byteLength(out)) return { ...tool(e.name, input, reference), referenced: true };
          o.skipped['no-size-gain'] = (o.skipped['no-size-gain'] || 0) + 1;
        } else o.skipped['clipped-input'] = (o.skipped['clipped-input'] || 0) + 1;
      }
      const more =
        !e.aborted && Number.isInteger(e.seq) && (out.length < raw.length || JSON.stringify(input) !== JSON.stringify(args))
          ? `\n(Shortened here. Full record: ${readBack(e.seq)})`
          : '';
      const keepRaw = more && JSON.stringify(input) === JSON.stringify(args) && Buffer.byteLength(out + more) >= Buffer.byteLength(raw);
      return tool(e.name, input, e.aborted ? '(stopped before it finished)' : keepRaw ? raw : (out || '(no output)') + more, !!e.isError || !!e.aborted);
    }
    default:
      if (e.direct && e.via && !e.ask) return tool('mcp__bridge__SendToUser', { message: text }, 'Delivered.');
      return { role: 'assistant', text: `${text}${o.fileNote(e)}` };
  }
}

export function replayItems(
  entries,
  { user = 'User', limit = REPLAY_CHARS, full = new Map(), quote = () => '', fileNote = () => '', mask = false, keep = MASK_KEEP, referenceChat } = {},
) {
  const o = { full, quote, fileNote, mask, keep, referenceChat: mask && referenceChat, skipped: {} };
  const items = [];
  let total = 0;
  let tools = 0;
  let messages = 0;
  let images = 0;
  let k = entries.length - 1;
  for (; k >= 0; k--) {
    const e = entries[k];
    const it = itemOf(e, tools, o);
    const size = it.role === 'tool' ? JSON.stringify(it.input).length + it.output.length : it.text.length;
    if (items.length && total + size > limit) break;
    total += size;
    if (it.files) {
      const pick = it.files.slice(0, Math.max(0, IMAGES - images));
      images += pick.length;
      it.files = pick;
    }
    items.unshift(it);
    if (e.kind === 'tool') tools++;
    else messages++;
  }
  const before = entries.slice(0, k + 1);
  const older = before.filter((e) => e.kind !== 'tool');
  if (older.length || (mask && before.length) || (items.length && items[0].role !== 'user')) {
    const last = mask && older.length ? handoffText(older.slice(-1), { user, limit: 0 }).text : '';
    const note = mask ? olderNote(before, { user, last }) : older.length ? handoffText(older, { user, limit: 0 }).text : '';
    items.unshift({
      role: 'user',
      text: `<app-context>\nHost note: this conversation started earlier; full history is searchable via transcript tools.${note ? `\n${note}` : ''}\n</app-context>`,
    });
  }
  const chars = items.reduce((n, it) => n + (it.role === 'tool' ? JSON.stringify(it.input).length + it.output.length : it.text.length), 0);
  return { items, messages, tools, older: older.length, chars, start: k + 1, skipped: o.skipped };
}

const safeName = (n) => String(n).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'tool';

/**
 * Serialize replay items into OpenAI Codex `thread/inject_items` wire format.
 */
export function codexItems(items, imagesOf = () => []) {
  const out = [];
  for (const it of items) {
    if (it.role === 'user') {
      out.push({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: it.text }, ...imagesOf(it).map((i) => ({ type: 'input_image', image_url: `data:${i.mime};base64,${i.data}` }))],
      });
    } else if (it.role === 'assistant') {
      out.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: it.text }] });
    } else {
      const cmd = it.name === 'Bash' && typeof it.input.command === 'string';
      const call_id = `call_${it.id}`;
      out.push({
        type: 'function_call',
        name: cmd ? 'exec_command' : safeName(it.name.replace(/^(?:mcp__)?(?:bridge|team)__/, 'bridge__')),
        arguments: JSON.stringify(cmd ? { cmd: it.input.command } : it.input),
        call_id,
      });
      out.push({ type: 'function_call_output', call_id, output: it.error ? `FAILED: ${it.output}` : it.output });
    }
  }
  return out;
}

/**
 * Serialize replay items into Claude Code JSONL transcript lines.
 */
export function claudeLines(items, { sessionId, cwd, model, parent = null, imagesOf = () => [] }) {
  const lines = [];
  const add = (type, message, at = {}) => {
    const uuid = crypto.randomUUID();
    lines.push(
      JSON.stringify({
        parentUuid: parent,
        isSidechain: false,
        type,
        message,
        uuid,
        timestamp: new Date().toISOString(),
        userType: 'external',
        entrypoint: 'sdk-ts',
        cwd,
        sessionId,
        ...at,
      }),
    );
    parent = uuid;
    return uuid;
  };
  const bot = (content, stop_reason) =>
    add('assistant', {
      id: `msg_${crypto.randomUUID().replaceAll('-', '')}`,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    });
  for (const it of items) {
    if (it.role === 'user') {
      const imgs = imagesOf(it).map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } }));
      add('user', { role: 'user', content: imgs.length ? [{ type: 'text', text: it.text }, ...imgs] : it.text });
    } else if (it.role === 'assistant') {
      bot([{ type: 'text', text: it.text }], 'end_turn');
    } else {
      const id = `toolu_${it.id}`;
      const name = it.core && it.core !== 'claude' && it.name === 'Edit' ? 'apply_patch' : safeName(it.name);
      const a = bot([{ type: 'tool_use', id, name, input: it.input }], 'tool_use');
      add('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: it.output, ...(it.error ? { is_error: true } : {}) }] }, { sourceToolAssistantUUID: a });
    }
  }
  return lines;
}

export function lastUuid(text) {
  let end = text.length;
  while (end > 0) {
    const at = text.lastIndexOf('\n', end - 1);
    const line = text.slice(at + 1, end);
    end = at;
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.uuid && !e.isSidechain && ['user', 'assistant', 'system', 'attachment'].includes(e.type)) return e.uuid;
    } catch {}
  }
  return '';
}
