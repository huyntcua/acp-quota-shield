// Quota Shield — Stateful, cache-preserving tool-output slimmer.
//
// Compresses repetitive tool outputs AT THE SOURCE before they first enter the
// model context. Unlike history-rewriting proxies, prompt prefixes remain
// immutable so provider prompt caching stays intact.
//
// Lossless tier (reconstructible via applyTabDelta / expandJson / expandRuns / expandRefs):
//   1. Incremental browser Tab Context deltas
//   2. Repeated <system-reminder> block deduplication
//   3. Compact JSON & uniform JSON object-array table encoding
//   4. Consecutive duplicate line collapsing & long-line back-references
//
// Strong tier (optional, powered by crush.mjs):
//   Writes the lossless full output to disk (mode 0600, auto-pruned) BEFORE
//   emitting the compressed view with an exact file path + line count header.

//

//

//

//

//

//

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { crush, isViewer, readJson, relayJson, wrapLong, CRUSH_MIN, TINY_MIN, LONG_LINE, NOTE_MARK } from './crush.mjs';

const TEAM_PREFIX = 'mcp__team__';
const CHROME_PREFIX = 'mcp__claude-in-chrome__';

export const SLIM_MATCHER = 'Bash|mcp__.*';

const MIN_SAVE = 40;
const IDLE_RESET_MS = 45 * 60_000;

const BIG_RESULT = 20_000;
const MAX_STATES = 300;

export const REFRESH_EVERY = 30;

export const TOKENS_PER_CHAR = { tabs: 0.6, other: 0.51 };
export const KINDS = ['tabs', 'reminders', 'json', 'repeats', 'crush'];

const CRUSH_GAIN = { lossy: 2400, small: 1500, tiny: 500, lossless: 800, diffContextOnly: 900 };
const CRUSH_RATIO = 0.75;
const DIFF_CTX_RATIO = 0.72;
const SMALL_RATIO = 0.5;
const OUT_KEEP_MS = 14 * 86_400_000;
const OUT_KEEP_FILES = 500;
const OUT_KEEP_BYTES = 200 * 1024 * 1024;
const PRUNE_EVERY = 100;
const safeId = (id) => String(id || '_').replace(/[^\w-]/g, '_');

const dirId = (id) => {
  const s = safeId(id);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s) ? s.slice(0, 8) : s;
};
const OUT_FILE = /^[0-9a-f]{10}\.(?:txt|html)$/;
const BIG_COPY = 20_000;

const isFullImage = (b) => !!b && b.type === 'image' && !!b.source && b.source.type === 'base64' && typeof b.source.media_type === 'string' && typeof b.source.data === 'string' && b.source.data.length >= 64;

//   \n\nTab Context:
//   - Executed on tabId: 12
//   - Available tabs:

const TAB_BLOCK = /^(\s*)Tab Context:\n((?:- [^\n]*\n)+)((?:  • [^\n]*(?:\n|$))+)$/;
const TAB_LINE = /^  • tabId (\d+): (.*)$/;
const TAB_REST = /^"([\s\S]*)" \("([^"]*)"\)$/;
const AVAIL = '- Available tabs:';
const EXEC = /^- Executed on tabId: (\d+)$/;

//   - Available tabs: same 9 as before
//   - Available tabs: 9, same as before except:

//   - Closed: tabId 3, tabId 4
const SAME = 'as before';
const SAME_ALL = `Tab Context: same ${SAME}`;
const NOW_ENDS = 'URL now ends "';
const NOW_URL = 'URL now "';
const CLOSED = '- Closed: ';

const hiddenNote = (n, told) => `- ${n} background tab${n > 1 ? 's' : ''}: only the URL ?query/#hash changed (not shown${told ? '' : '; tabs_context_mcp lists them'})`;

function parseTabBlock(headers, bullets) {
  const head = headers.split('\n').filter(Boolean);
  if (head.filter((h) => h.startsWith(AVAIL)).length !== 1 || !head.includes(AVAIL)) return null;
  const tabs = new Map();
  for (const l of bullets.split('\n')) {
    if (!l) continue;
    const m = TAB_LINE.exec(l);

    if (!m || tabs.has(m[1]) || !m[2].startsWith('"')) return null;
    tabs.set(m[1], m[2]);
  }
  return tabs.size ? { head, tabs } : null;
}

export function parseTabs(text) {
  const m = TAB_BLOCK.exec(String(text));
  return (m && parseTabBlock(m[2], m[3])?.tabs) || null;
}

const queryAt = (u) => {
  const i = u.search(/[?#]/);
  return i < 0 ? u.length : i;
};

function changeOf(old, rest) {
  const a = TAB_REST.exec(old);
  const b = TAB_REST.exec(rest);
  if (!a || !b || a[1] !== b[1]) return rest;
  const cb = queryAt(b[2]);
  const short = cb < b[2].length && a[2].slice(0, queryAt(a[2])) === b[2].slice(0, cb) ? `${NOW_ENDS}${b[2].slice(cb)}"` : `${NOW_URL}${b[2]}"`;
  return short.length < rest.length ? short : rest;
}

function renderTabDelta({ head, tabs }, prev, { shortUrl, strong, told, sameHead }) {
  const exec = head.map((h) => EXEC.exec(h)).find(Boolean)?.[1];
  const lines = [];
  const known = new Map();
  let hidden = 0;
  for (const [id, rest] of tabs) {
    const old = prev.get(id);
    known.set(id, rest);
    if (old === rest) continue;
    const change = old === undefined || !shortUrl ? rest : changeOf(old, rest);
    if (strong && id !== exec && change.startsWith(NOW_ENDS)) {
      hidden++;
      known.set(id, old);
    } else lines.push(`  • tabId ${id}: ${change}`);
  }
  const closed = [...prev.keys()].filter((id) => !tabs.has(id));
  if (sameHead && !lines.length && !closed.length) return { text: hidden ? `${SAME_ALL}\n${hiddenNote(hidden, told)}` : SAME_ALL, known, hidden };
  const out = ['Tab Context:'];
  for (const h of head) {
    if (h !== AVAIL) {
      out.push(h);
      continue;
    }
    out.push(lines.length ? `- Available tabs: ${tabs.size}, same ${SAME} except:` : `- Available tabs: same ${tabs.size} ${SAME}`);
    out.push(...lines);
    if (closed.length) out.push(CLOSED + closed.map((id) => `tabId ${id}`).join(', '));
    if (hidden) out.push(hiddenNote(hidden, told));
  }
  return { text: out.join('\n'), known, hidden };
}

export function applyTabDelta(prev, text) {
  const lines = String(text).split('\n');
  if (lines.find((l) => l.trim()) === SAME_ALL) return prev ? new Map(prev) : null;
  const at = lines.findIndex((l) => l.startsWith(AVAIL));
  if (at < 0) return null;
  const short = lines[at] !== AVAIL;
  if (short && !prev) return null;
  const tabs = short ? new Map(prev) : new Map();
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    const m = TAB_LINE.exec(l);
    if (m) {
      let rest = m[2];
      const old = TAB_REST.exec(tabs.get(m[1]) || '');
      if (short && old && rest.startsWith(NOW_ENDS)) rest = `"${old[1]}" ("${old[2].slice(0, queryAt(old[2]))}${rest.slice(NOW_ENDS.length, -1)}")`;
      else if (short && old && rest.startsWith(NOW_URL)) rest = `"${old[1]}" ("${rest.slice(NOW_URL.length, -1)}")`;
      tabs.set(m[1], rest);
    } else if (short && l.startsWith(CLOSED)) {
      for (const id of l.slice(CLOSED.length).match(/\d+/g) || []) tabs.delete(id);
    } else if (l) break;
  }
  return tabs;
}

function slimTabBlock(text, st, mode, acc, opt) {
  const m = TAB_BLOCK.exec(text);
  const parsed = m && parseTabBlock(m[2], m[3]);
  if (!parsed || mode === 'unsure') {
    st.tabs = null;
    return text;
  }
  const prev = st.tabs;
  const head = parsed.head.filter((h) => h !== AVAIL).join('\n');
  const sameHead = st.tabHead === head;
  st.tabs = parsed.tabs;
  st.tabHead = head;
  acc.tabsBefore += text.length;
  if (!prev || mode !== 'delta' || st.sinceFull >= opt.refreshEvery) {
    st.sinceFull = 0;
    st.told = false;
    return text;
  }
  const d = renderTabDelta(parsed, prev, { ...opt, told: st.told, sameHead });
  const delta = m[1] + d.text + (text.endsWith('\n') ? '\n' : '');

  if (delta.length > text.length * 0.7 || text.length - delta.length < MIN_SAVE) {
    st.sinceFull = 0;
    st.told = false;
    return text;
  }
  st.tabs = d.known;
  if (d.hidden) st.told = true;
  st.sinceFull++;
  acc.tabs += text.length - delta.length;
  return delta;
}

const REMINDER_BLOCK = /^(\s*)<system-reminder>([\s\S]*)<\/system-reminder>(\s*)$/;

function slimReminderBlock(text, m, st, mode, acc) {
  const key = m[2].trim();
  if (key.length < 150 || mode === 'unsure') return text;
  if (!st.reminders.has(key)) {
    if (st.reminders.size >= 40) st.reminders.clear();
    st.reminders.add(key);
    return text;
  }
  if (mode !== 'delta') return text;

  const others = [...st.reminders].filter((k) => k !== key);
  const heads = [40, 72, 120].map((n) => key.slice(0, n).replace(/\s+\S*$/, ''));
  const tail = key.slice(-40).replace(/^\S*\s+/, '');
  const head = heads.find((q) => others.every((k) => !k.startsWith(q)));
  const quote = head ? `${head}…` : others.every((k) => !(k.startsWith(heads[0]) && k.endsWith(tail))) ? `${heads[0]} … ${tail}` : null;
  if (!quote) return text;
  const short = `${m[1]}<system-reminder>Same reminder as before: "${quote}"</system-reminder>${m[3]}`;
  if (short.length >= text.length) return text;
  acc.reminders += text.length - short.length;
  return short;
}

// ---------- 3. JSON ----------
const TABLE = '@table';
const ODD = '~';
const NEST_MAX = 3;
const TABLE_MIN = 4;
const SIMPLE_KEY = /^[A-Za-z_][\w.$-]*$/;
const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);

const isPlainText = (v) => typeof v === 'string' && v.length > 0 && !/[",\\\u0000-\u001f]/.test(v) && v.trim() === v;
const keySig = (o) => JSON.stringify(Object.keys(o));

function columnOf(key, vals, depth) {
  if (depth < NEST_MAX && vals.every(isObj)) {
    const keys = Object.keys(vals[0]);
    const sig = JSON.stringify(keys);
    if (keys.length && keys.every((k) => SIMPLE_KEY.test(k)) && vals.every((v) => keySig(v) === sig)) {
      return { key, kids: keys.map((k) => columnOf(k, vals.map((v) => v[k]), depth + 1)) };
    }
  }
  return { key, text: vals.every(isPlainText) };
}

function tablePlan(arr) {
  if (arr.length < TABLE_MIN) return null;
  const sigs = arr.map((o) => (isObj(o) ? keySig(o) : null));
  const count = new Map();
  let best = null;
  for (const s of sigs) {
    if (s === null) continue;
    const c = (count.get(s) || 0) + 1;
    count.set(s, c);
    if (best === null || c > count.get(best)) best = s;
  }
  if (best === null || count.get(best) < TABLE_MIN || count.get(best) < arr.length * 0.6) return null;
  const keys = JSON.parse(best);
  if (keys.length < 2 || !keys.every((k) => SIMPLE_KEY.test(k))) return null;
  const main = sigs.map((s) => s === best);
  const rows = arr.filter((_, i) => main[i]);
  const cols = keys.map((k) => columnOf(k, rows.map((r) => r[k]), 1));

  let first = cols[0];
  let get = (r) => r[keys[0]];
  while (first.kids) {
    const up = get;
    const k = first.kids[0].key;
    get = (r) => up(r)[k];
    first = first.kids[0];
  }
  if (first.text && rows.some((r) => get(r).startsWith(ODD))) first.text = false;
  return { cols, main, odd: arr.length - rows.length };
}

const headOf = (c) => (c.kids ? `${c.key}{${c.kids.map(headOf).join(',')}}` : c.text ? `${c.key}:text` : c.key);
const cellsOf = (c, v, out) => {
  if (c.kids) for (const k of c.kids) cellsOf(k, v[k.key], out);
  else out.push(c.text ? v : v === null ? '' : JSON.stringify(v));
};

function renderTable({ plan, rows }, n) {
  const body = rows.map((o, i) => {
    if (!plan.main[i]) return ODD + JSON.stringify(o);
    const out = [];
    for (const c of plan.cols) cellsOf(c, o[c.key], out);
    return out.join(',');
  });
  const nested = plan.cols.some((c) => c.kids) ? ' ("k{a,b}" = object k with keys a and b)' : '';
  const odd = plan.odd ? '; a line starting with "~" is an element with other keys, written as its full JSON' : '';
  const note = `first line = column keys${nested}, then one row per line: comma-separated JSON values, empty = null, ":text" columns are plain strings without quotes${odd} (array of objects, nothing removed)`;
  return [`${TABLE}${n}: ${rows.length} rows; ${note}`, plan.cols.map(headOf).join(','), ...body];
}

function parseHead(s) {
  let i = 0;
  const list = (inner) => {
    const cols = [];
    for (;;) {
      let j = i;
      while (j < s.length && s[j] !== ',' && s[j] !== '{' && s[j] !== '}') j++;
      if (j === i) throw new Error('Malformed table header line');
      const name = s.slice(i, j);
      i = j;
      if (s[i] === '{') {
        i++;
        cols.push({ key: name, kids: list(true) });
      } else {
        const text = name.endsWith(':text');
        cols.push({ key: text ? name.slice(0, -5) : name, text });
      }
      if (s[i] === ',') {
        i++;
        continue;
      }
      if (inner ? s[i] !== '}' : i !== s.length) throw new Error('Malformed table header line');
      if (inner) i++;
      return cols;
    }
  };
  return list(false);
}
const leavesOf = (cols, out = []) => {
  for (const c of cols) c.kids ? leavesOf(c.kids, out) : out.push(c.text);
  return out;
};
const buildRow = (cols, cells, at) => Object.fromEntries(cols.map((c) => [c.key, c.kids ? buildRow(c.kids, cells, at) : cells[at.i++]]));

function parseTableRow(line, text) {
  const out = [];
  let i = 0;
  for (const plain of text) {
    if (i > line.length) throw new Error('Table row has fewer columns than header');
    let j = i;
    if (plain) {
      j = line.indexOf(',', i);
      if (j < 0) j = line.length;
      out.push(line.slice(i, j));
    } else {
      let depth = 0;
      let inStr = false;
      for (; j < line.length; j++) {
        const c = line[j];
        if (inStr) {
          if (c === '\\') j++;
          else if (c === '"') inStr = false;
        } else if (c === '"') inStr = true;
        else if (c === '[' || c === '{') depth++;
        else if (c === ']' || c === '}') depth--;
        else if (c === ',' && depth === 0) break;
      }
      out.push(j === i ? null : JSON.parse(line.slice(i, j)));
    }
    i = j + 1;
  }
  if (i !== line.length + 1) throw new Error('Table row column count does not match header');
  return out;
}

export function compactJson(text) {
  const raw = String(text);
  const src = raw.trim();
  if (src.length < 300 || !/^[[{]/.test(src) || !/[\]}]$/.test(src) || src.includes(TABLE)) return null;

  const read = readJson(src, true);
  if (!read) return null;
  const v = read.v;
  const mini = JSON.stringify(v);
  const tables = [];
  const walk = (x) => {
    if (Array.isArray(x)) {
      const plan = tablePlan(x);
      if (!plan) return x.map(walk);

      const t = { plan, rows: x };
      if (renderTable(t, 9).join('\n').length > JSON.stringify(x).length * 0.92) return x.map(walk);
      tables.push(t);
      return `${TABLE}${tables.length}`;
    }
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, walk(val)]));
    return x;
  };
  const root = walk(v);
  const parts = root === `${TABLE}1` ? [] : [JSON.stringify(root)];
  tables.forEach((t, i) => parts.push(...renderTable(t, i + 1)));
  let out = parts.join('\n');
  if (tables.length) {
    try {
      if (JSON.stringify(expandJson(out)) !== mini) out = mini;
    } catch {
      out = mini;
    }
  }
  out = read.unmark(out);
  if (src.length - out.length < 100 || out.length > src.length * 0.88) return null;
  const at = raw.indexOf(src);
  return raw.slice(0, at) + out + raw.slice(at + src.length);
}

export function expandJson(text) {
  const lines = String(text).trim().split('\n');
  const tables = new Map();
  let root;
  let i = 0;
  if (!lines[0].startsWith(TABLE)) root = JSON.parse(lines[i++]);
  while (i < lines.length) {
    const m = /^@table(\d+): (\d+) rows/.exec(lines[i]);
    if (!m) throw new Error('Not a compact JSON table');
    const cols = parseHead(lines[i + 1]);
    const text = leavesOf(cols);
    const body = lines.slice(i + 2, i + 2 + Number(m[2]));
    if (body.length !== Number(m[2])) throw new Error('Compact JSON table row count mismatch');
    const rows = body.map((l) => (l.startsWith(ODD) ? JSON.parse(l.slice(1)) : buildRow(cols, parseTableRow(l, text), { i: 0 })));
    tables.set(`${TABLE}${m[1]}`, rows);
    i += 2 + Number(m[2]);
  }
  if (root === undefined) return tables.get(`${TABLE}1`);
  const back = (x) => {
    if (typeof x === 'string' && tables.has(x)) return tables.get(x);
    if (Array.isArray(x)) return x.map(back);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, back(val)]));
    return x;
  };
  return back(root);
}

const RUN_NOTE = /^\[… the line above repeats (\d+) more times\]$/;

export function collapseRuns(text, acc = { repeats: 0 }) {
  if (text.length < 400) return text;
  const lines = text.split('\n');
  if (lines.some((l) => RUN_NOTE.test(l))) return text;
  const out = [];
  let saved = 0;
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    const n = j - i;
    const note = `[… the line above repeats ${n - 1} more times]`;
    const gain = (n - 1) * (lines[i].length + 1) - (note.length + 1);
    if (n >= 4 && lines[i].length >= 8 && gain > 0) {
      out.push(lines[i], note);
      saved += gain;
    } else for (let k = i; k < j; k++) out.push(lines[k]);
    i = j;
  }
  if (saved < 100) return text;
  acc.repeats += saved;
  return out.join('\n');
}

export function expandRuns(text) {
  const out = [];
  for (const l of String(text).split('\n')) {
    const m = RUN_NOTE.exec(l);
    if (m && out.length) for (let k = Number(m[1]); k > 0; k--) out.push(out[out.length - 1]);
    else out.push(l);
  }
  return out.join('\n');
}

const REF_MIN = 160;
const REF_NOTE = /^\[same as the earlier line that starts "(.*)…"\]$/;
const REF_HEADS = [28, 48, 80, 120];

export function dedupeLines(text, acc = { repeats: 0 }) {
  if (text.length < 1000) return text;
  const lines = text.split('\n');
  const count = new Map();
  for (const l of lines) {
    if (l.charCodeAt(0) === 91 && REF_NOTE.test(l)) return text;
    if (l.length >= REF_MIN) count.set(l, (count.get(l) || 0) + 1);
  }
  const again = [...count].filter(([, c]) => c > 1).map(([l]) => l);
  if (!again.length) return text;
  const distinct = new Set(lines);
  const quotes = new Map();
  for (const n of REF_HEADS) {
    const todo = again.filter((l) => !quotes.has(l));
    if (!todo.length) break;
    const heads = new Map();
    for (const l of distinct) {
      if (l.length < n) continue;
      const h = l.slice(0, n);
      heads.set(h, (heads.get(h) || 0) + 1);
    }

    for (const l of todo) if (heads.get(l.slice(0, n)) === 1) quotes.set(l, l.slice(0, n + /^\S{0,16}/.exec(l.slice(n))[0].length));
  }
  const seen = new Set();
  let saved = 0;
  const out = lines.map((l) => {
    const q = quotes.get(l);
    if (q === undefined) return l;
    if (!seen.has(l)) {
      seen.add(l);
      return l;
    }
    const note = `[same as the earlier line that starts "${q}…"]`;
    if (l.length - note.length < 60) return l;
    saved += l.length - note.length;
    return note;
  });
  if (saved < 100) return text;
  acc.repeats += saved;
  return out.join('\n');
}

export function expandRefs(text) {
  const out = [];
  for (const l of String(text).split('\n')) {
    const m = REF_NOTE.exec(l);
    if (!m) {
      out.push(l);
      continue;
    }
    const first = out.find((x) => x.startsWith(m[1]));
    if (first === undefined || out.some((x) => x.startsWith(m[1]) && x !== first)) throw new Error('Back-reference does not resolve to a unique line');
    out.push(first);
  }
  return out.join('\n');
}

const zero = () => ({ n: 0, hit: 0, before: 0, tabsBefore: 0, tabs: 0, reminders: 0, json: 0, repeats: 0, crush: 0 });
const dayKey = (ts) => new Date(ts).toLocaleDateString('sv-SE');
const ZERO_KEYS = Object.keys(zero());

const addInto = (a, b) => {
  for (const k of ZERO_KEYS) a[k] = (Number(a[k]) || 0) + (Number(b[k]) || 0);
  return a;
};

export function withTotals(c) {
  const saved = KINDS.reduce((s, k) => s + (c[k] || 0), 0);
  const tokensSaved = Math.round((c.tabs || 0) * TOKENS_PER_CHAR.tabs + (saved - (c.tabs || 0)) * TOKENS_PER_CHAR.other);
  const tokensBefore = Math.round((c.tabsBefore || 0) * TOKENS_PER_CHAR.tabs + ((c.before || 0) - (c.tabsBefore || 0)) * TOKENS_PER_CHAR.other);
  return { ...c, saved, tokens: tokensSaved, tokensBefore, tokensAfter: tokensBefore - tokensSaved, tokensSaved };
}

class SlimStats {
  constructor(file, now) {
    this.file = file;
    this.now = now;
    this.days = {};
    this._timer = null;
    if (file) {
      try {
        const d = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (d && typeof d.days === 'object' && d.days) this.days = d.days;
      } catch {
        
      }
    }
  }

  add(botId, rec) {
    const day = (this.days[dayKey(this.now())] ||= {});
    addInto((day[botId || '_'] ||= zero()), rec);
    if (!this.file || this._timer) return;
    this._timer = setTimeout(() => this.flush(), 5000);
    this._timer.unref?.();
  }

  flush() {
    if (!this._timer) return;
    clearTimeout(this._timer);
    this._timer = null;
    const keep = Object.keys(this.days).sort().slice(-120);
    this.days = Object.fromEntries(keep.map((d) => [d, this.days[d]]));
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, days: this.days }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      
    }
  }

  report({ from = null, to = null } = {}) {
    const total = zero();
    const byBot = {};
    for (const [day, bots] of Object.entries(this.days)) {
      if ((from && day < from) || (to && day > to)) continue;
      for (const [id, c] of Object.entries(bots || {})) {
        addInto(total, c);
        addInto((byBot[id] ||= zero()), c);
      }
    }
    return { total: withTotals(total), byBot: Object.fromEntries(Object.entries(byBot).map(([id, c]) => [id, withTotals(c)])) };
  }
}

export class Slimmer {

  constructor({ file = null, dir = null, now = Date.now, refreshEvery = REFRESH_EVERY, shortUrl = true } = {}) {
    this.now = now;
    this.dir = dir;
    this.opt = { refreshEvery, shortUrl };
    this.states = new Map();
    this.stats = new SlimStats(file, now);
    this._writes = 0;
    if (dir) {

      const t = setTimeout(() => this.prune(), 30_000);
      t.unref?.();
    }
  }

  outDir(botId) {
    if (!this.dir) return null;
    const d = path.join(this.dir, dirId(botId));
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  }

  dropBot(botId) {
    if (!this.dir || !botId) return;
    try {
      fs.rmSync(path.join(this.dir, dirId(botId)), { recursive: true, force: true });
    } catch {
      
    }
  }

  prune() {
    if (!this.dir) return;
    try {
      const limit = this.now() - OUT_KEEP_MS;
      for (const bot of fs.readdirSync(this.dir, { withFileTypes: true })) {
        if (!bot.isDirectory()) continue;
        const d = path.join(this.dir, bot.name);
        const files = [];
        for (const f of fs.readdirSync(d)) {
          if (!OUT_FILE.test(f)) continue;
          const st = fs.statSync(path.join(d, f));
          files.push({ f, at: st.mtimeMs, size: st.size });
        }
        files.sort((x, y) => y.at - x.at);
        let bytes = 0;
        files.forEach((x, i) => {
          bytes += x.size;
          if (x.at < limit || i >= OUT_KEEP_FILES || bytes > OUT_KEEP_BYTES) fs.rmSync(path.join(d, x.f), { force: true });
        });
      }
    } catch {
      
    }
  }

  _crush(orig, cur, { tool, command, botId }) {
    if (!this.dir || orig.length < TINY_MIN) return null;

    if (command && command.includes(path.basename(this.dir))) return null;
    const r = crush(orig, { command, tool });
    if (!r) return null;

    const long = orig.split('\n').some((l) => l.length > LONG_LINE);
    const relaid = long && r.kind === 'json' ? relayJson(orig) : null;

    const full = r.saved ?? relaid ?? (long ? wrapLong(orig) : orig);
    const file = path.join(this.dir, dirId(botId), `${crypto.createHash('sha1').update(orig).digest('hex').slice(0, 10)}.txt`);
    const raw = r.saved ? `${file.slice(0, -4)}.html` : null;
    const lines = full.split('\n').length;

    const tip = full.length > BIG_COPY ? ' — Grep it or Read part of it' : '';
    const count = `${lines.toLocaleString('en-US')} line${lines === 1 ? '' : 's'}`;
    const copy = raw
      ? `Page text (${count}): ${file}${tip}; raw HTML: ${raw}`
      : `Full ${relaid ? 'JSON' : 'output'} (${count}${!relaid && full !== orig ? ', long lines wrapped' : ''}): ${file}${tip}`;
    const note = `[${NOTE_MARK}${r.what ? `: ${r.what}` : ''}. ${copy}]`;
    const out = r.body ? `${note}\n${r.body}` : note;
    const gain = cur.length - out.length;
    const half = out.length <= cur.length * SMALL_RATIO;
    const diffCtxOnly = r.kind === 'diff' && r.allChangesKept;
    const worth = !r.lossy
      ? gain >= CRUSH_GAIN.lossless
      : diffCtxOnly && gain >= CRUSH_GAIN.diffContextOnly && out.length <= cur.length * DIFF_CTX_RATIO
        ? true
        : orig.length < CRUSH_MIN
          ? gain >= CRUSH_GAIN.tiny && half
          : gain >= CRUSH_GAIN.lossy || (gain >= CRUSH_GAIN.small && half);
    if (out.length > cur.length * CRUSH_RATIO || !worth) return null;
    try {
      this.outDir(botId);
      fs.writeFileSync(file, full, { mode: 0o600 });
      if (raw) fs.writeFileSync(raw, orig, { mode: 0o600 });
    } catch {
      return null;
    }
    if (++this._writes % PRUNE_EVERY === 0) this.prune();
    return out;
  }

  _state(key) {
    let st = this.states.get(key);
    if (st) this.states.delete(key);
    else st = { tabs: null, tabHead: null, told: false, sinceFull: 0, reminders: new Set(), at: this.now() };
    this.states.set(key, st);
    if (this.states.size > MAX_STATES) this.states.delete(this.states.keys().next().value);
    return st;
  }

  reset(sessionId) {
    if (!sessionId) return;
    for (const k of [...this.states.keys()]) if (k.startsWith(`${sessionId}|`)) this.states.delete(k);
  }

  flush() {
    this.stats.flush();
  }

  report(range) {
    return this.stats.report(range);
  }

  apply(input, { botId = null, strong = false, recordStats = true } = {}) {
    const name = String(input?.tool_name || '');
    const r = input?.tool_response;
    if (r == null || name.startsWith(TEAM_PREFIX)) return null;
    const mcp = name.startsWith('mcp__');
    if (!mcp && name !== 'Bash') return null;
    const acc = { tabsBefore: 0, tabs: 0, reminders: 0, json: 0, repeats: 0, crush: 0 };
    let before = 0;
    const command = !mcp && typeof input?.tool_input?.command === 'string' ? input.tool_input.command : '';

    const data = (s) => {
      before += s.length;
      const part = { json: 0, repeats: 0 };
      let out = s;
      const j = mcp ? compactJson(s) : null;
      if (j !== null) {
        part.json = s.length - j.length;
        out = j;
      }
      out = collapseRuns(out, part);

      if (!isViewer(command, name)) {
        const refs = { repeats: 0 };
        const d = dedupeLines(out, refs);
        if (d.length <= BIG_RESULT) {
          out = d;
          part.repeats += refs.repeats;
        }
      }
      const c = strong ? this._crush(s, out, { tool: name, command, botId }) : null;
      if (c !== null) {
        acc.crush += s.length - c.length;
        return c;
      }
      acc.json += part.json;
      acc.repeats += part.repeats;
      return out;
    };
    let output;
    if (typeof r === 'string') output = data(r);
    else if (!mcp) {
      if (typeof r !== 'object' || Array.isArray(r) || r.isImage) return null;
      output = { ...r };
      for (const k of ['stdout', 'stderr']) if (typeof r[k] === 'string') output[k] = data(r[k]);
    } else {
      if (!Array.isArray(r)) return null;

      const st = this._state(`${input.session_id || ''}|${input.agent_id || ''}`);
      const t = this.now();
      if (t - st.at > IDLE_RESET_MS) {
        st.tabs = null;
        st.reminders.clear();
      }
      st.at = t;
      const isText = (b) => !!b && b.type === 'text' && typeof b.text === 'string';
      const allText = r.every(isText);
      const size = r.reduce((s, b) => s + (isText(b) ? b.text.length : 0), 0);

      const intact = allText || r.every((b) => isText(b) || isFullImage(b));
      const mode = size > BIG_RESULT ? 'unsure' : !intact || name.endsWith('__tabs_context_mcp') ? 'keep' : 'delta';
      const chrome = name.startsWith(CHROME_PREFIX);
      output = r.map((b) => {
        if (!isText(b)) return b;
        const s = b.text;
        let out = s;
        const rem = REMINDER_BLOCK.exec(s);
        if (chrome && /^\s*Tab Context:\n/.test(s)) {
          before += s.length;
          out = slimTabBlock(s, st, mode, acc, { ...this.opt, strong });
        } else if (rem && !rem[2].includes('<system-reminder>')) {
          before += s.length;
          out = slimReminderBlock(s, rem, st, mode, acc);
        } else if (allText) out = data(s);
        else before += s.length;
        return out === s ? b : { ...b, text: out };
      });
    }
    const by = { tabs: acc.tabs, reminders: acc.reminders, json: acc.json, repeats: acc.repeats, crush: acc.crush };
    const saved = KINDS.reduce((s, k) => s + by[k], 0);

    const hit = saved >= MIN_SAVE;
    if (recordStats) this.stats.add(botId, hit ? { n: 1, hit: 1, before, ...acc } : { n: 1, before, tabsBefore: acc.tabsBefore });
    return hit ? { output, saved, before, by } : null;
  }
}
