// Tiered older-message digest and touched-path index for masked cold replay.
// Preserves user instructions longest, assistant conclusions second, working
// notes briefly, and appends an index of files/directories touched by older tools.
import path from 'node:path';
import { who } from './handoff.mjs';

const clip = (s, n) => (s.length > n ? s.slice(0, n) + `… (+${s.length - n} characters)` : s);
export const OLDER_TIERS = [14_000, 7_000, 3_000];
const CAP = { user: 1500, 'agent-in': 1500, routine: 400, end: 700, 'agent-out': 500, note: 160, log: 120 };
export const PATHS_CHARS = 3000;
const PATHS_TOP = 12;

const day = (ts) => new Date(ts || 0).toISOString().slice(0, 10);
const when = (ts) => new Date(ts || 0).toISOString().slice(5, 16).replace('T', ' ') + 'Z';

function rank(e, next) {
  if (e.kind === 'user' || e.kind === 'agent-in' || e.kind === 'routine') return [0, e.kind];
  if (e.kind === 'agent-out') return [1, 'agent-out'];
  if (e.log) return [2, 'log'];
  if (e.direct || !next || next.kind === 'user' || next.kind === 'agent-in' || next.kind === 'routine') return [1, 'end'];
  return [2, 'note'];
}

export function olderLines(msgs, { user = 'User', tiers = OLDER_TIERS } = {}) {
  const ranks = msgs.map((e, i) => rank(e, msgs[i + 1]));
  const keep = new Map();
  let spare = 0;
  tiers.forEach((budget, t) => {
    let room = budget + spare;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (ranks[i][0] !== t) continue;
      const e = msgs[i];
      const line = `${who(e, user)}: ${clip((e.text || '(no text)').replace(/\s+/g, ' ').trim(), CAP[ranks[i][1]])}`;
      if (line.length + 1 > room) break;
      room -= line.length + 1;
      keep.set(i, line);
    }
    spare = room;
  });
  const lines = [];
  let cur = null;
  let gap = false;
  msgs.forEach((e, i) => {
    if (!keep.has(i)) return void (gap = lines.length > 0);
    const d = day(e.ts);
    if (d !== cur) lines.push(`— ${(cur = d)} —`);
    else if (gap) lines.push('…');
    gap = false;
    lines.push(keep.get(i));
  });
  return { lines, kept: keep.size };
}

const SKIP = /^(\/dev|\/usr|\/bin|\/sbin|\/etc|\/tmp|\/private\/tmp|\/private\/var|\/var\/folders|\/opt\/homebrew|\/System|\/Library\/Developer)(\/|$)/;
const SEG = String.raw`[\p{L}\p{N}_.@%+-]+`;
const TOKEN = new RegExp(String.raw`(?:~|\.{1,2})?\/?${SEG}(?:\/${SEG})+\/?`, 'gu');
const QUOTED = /(["'])([^"'\n]*)\1/g;
const CD = /^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))\s*$/;
const WHOLE = /^(?:~|\.{1,2})?\/|\/.*\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const NOT_PATH = /[$*{}`[\]()^|?\\:]|\/[-\s]|,\//;
const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function tokens(s, absOnly) {
  const out = [];
  for (const m of s.matchAll(TOKEN)) {
    const p = m[0];
    const before = s.slice(0, m.index);
    const after = s[m.index + p.length] || '';
    if (/[\p{L}\p{N}_:$@=/})-]$/u.test(before) || /[$*{`[]/.test(after)) continue;
    if (absOnly && !p.startsWith('/') && !p.startsWith('~')) continue;
    out.push(p);
  }
  return out;
}

const resolveRel = (p, cwd) =>
  p.startsWith('/') || p.startsWith('~') ? p : cwd ? path.posix.join(cwd, p) : !/^\.\.?\//.test(p) && /\.[a-z][a-z0-9]{0,9}$/i.test(p) ? p : null;

/**
 * Extract [path, action] pairs referenced by a tool call (file args + shell commands).
 */
export function pathsOf(e) {
  const i = e.input || {};
  const how = EDITS.has(e.name) ? 'edited' : e.name === 'Read' ? 'read' : e.name === 'Grep' || e.name === 'Glob' ? 'searched' : 'used';
  const out = [];
  for (const k of ['file_path', 'notebook_path', 'path']) if (typeof i[k] === 'string' && i[k].includes('/')) out.push([i[k], how]);
  if (typeof i.command === 'string') {
    let cwd = null;
    for (const part of i.command.split(/&&|\|\||[;|\n]/)) {
      const s = part.trim();
      const cd = s.match(CD);
      if (cd) {
        const to = (cd[1] ?? cd[2] ?? cd[3]).replace(/\/+$/, '') || '/';
        cwd = to.startsWith('/') || to.startsWith('~') ? to : cwd ? path.posix.join(cwd, to) : null;
        continue;
      }
      const found = [];
      const rest = s.replace(QUOTED, (all, _q, body, at) => {
        const prose = / \//.test(body) || /(?:^|\s)(?:-m|--message=?|echo|printf)\s*$/.test(s.slice(0, at));
        if (!prose && WHOLE.test(body.trim()) && !NOT_PATH.test(body)) found.push(body.trim());
        else found.push(...tokens(body, true));
        return ' '.repeat(all.length);
      });
      found.push(...tokens(rest, false));
      for (const p of found) {
        const abs = resolveRel(p, cwd);
        if (abs) out.push([abs, how]);
      }
    }
  }
  return out
    .map(([p, h]) => [p.length > 1 ? p.replace(/\/+$/, '') : p, h])
    .filter(([p]) => p.length >= 4 && /\p{L}/u.test(p) && !SKIP.test(p) && (p.match(/\//g) || []).length >= 2);
}

export function pathLines(tools, { chars = PATHS_CHARS, top = PATHS_TOP } = {}) {
  const map = new Map();
  for (const e of tools) {
    for (const [p, how] of pathsOf(e)) {
      const r = map.get(p) || { p, n: 0, how: new Set(), seq: -1, ts: 0 };
      r.n++;
      r.how.add(how);
      if (Number.isInteger(e.seq) && e.seq > r.seq) Object.assign(r, { seq: e.seq, ts: e.ts });
      map.set(p, r);
    }
  }
  const all = [...map.values()];
  const pick = new Set([
    ...[...all].sort((a, b) => b.n - a.n || b.seq - a.seq).slice(0, top),
    ...[...all].sort((a, b) => b.seq - a.seq).slice(0, top),
  ]);
  const lines = [];
  let size = 0;
  for (const r of [...pick].sort((a, b) => b.seq - a.seq)) {
    const how = ['edited', 'read', 'searched', 'used'].find((h) => r.how.has(h));
    const line = `- ${r.p} — ${how} ${r.n}×${r.seq >= 0 ? `, last #${r.seq} (${when(r.ts)})` : ''}`;
    if ((size += line.length + 1) > chars) break;
    lines.push(line);
  }
  return { lines, total: map.size };
}

export function olderNote(before, { user = 'User', last = '' } = {}) {
  const msgs = before.filter((e) => e.kind !== 'tool');
  const tools = before.filter((e) => e.kind === 'tool');
  const body = last ? msgs.slice(0, -1) : msgs;
  const { lines, kept } = olderLines(body, { user });
  const used = pathLines(tools);
  const parts = [];
  if (lines.length) {
    const dropped = body.length - kept;
    parts.push(
      `(Older part — a digest, not the full record: ${kept} of ${body.length} older messages, oldest first. Messages to you are kept longest, your conclusions next, working notes cut to a line${dropped ? `; ${dropped} messages are left out ("…" marks a gap)` : ''}. Retrieve any omitted details from searchable history before relying on them.)\n${lines.join('\n')}`,
    );
  }
  if (used.lines.length) {
    parts.push(
      `(Files and folders touched by tools in the older part, most recent first${used.total > used.lines.length ? `; ${used.lines.length} of ${used.total}` : ''}.)\n${used.lines.join('\n')}`,
    );
  }
  if (last) parts.push(`(Last older message, in full)\n${last}`);
  return parts.join('\n\n').replace(/<(\/?)(app-context|handoff)/gi, '<\u200b$1$2');
}
