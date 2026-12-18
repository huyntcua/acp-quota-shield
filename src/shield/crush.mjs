// Quota Shield — Deterministic strong tool-output compressor.
// Summarizes large logs, JSON arrays, CSV/TSV/SQL/Markdown tables, diffs,
// grep output, file lists, HTML pages, configs, and source listings without
// calling an LLM. Designed to run at tool-result time to preserve prompt cache.

//

//      isTemplateSource).

export const CRUSH_MIN = 3000;

export const TINY_MIN = 700;
const TINY_NUMS = 600;
const TINY_LETTERS = 12;
let tiny = false;
const CRUSH_MAX = 4_000_000;
export const NOTE_MARK = 'Shortened by Quota Shield';

const NOTED = new RegExp(`^\\s*\\[(?:${NOTE_MARK}|Shortened by Claude Bot)`);
const LIST = '@list';

const LINE_CAP = 120;
const LOG_CHARS = 9000;
const LOG_CLIP = 300;
const CLIP = 400;
const PER_FILE = 5;

const ERR_A =
  /(?<![\w./-])(?:errors?|fail(?:ed|ure|ures|ing|s)?|fatal|panic(?:ked)?|exceptions?|traceback|critical|denied|refused|timed out|timeout|unauthori[sz]ed|forbidden|abort(?:ed)?|killed|crash(?:ed)?|segfault|segmentation fault|assertion|cannot|unable to|not found|no such file|unhandled|rejected|invalid|exit(?:ed)? (?:with )?(?:code|status) [1-9]\d*)(?!\w|[./-]\w)|(?<!\w)not ok\b|ERR!|[✗✘✖]/i;
const ERR_B = /[a-z](?:Error|Exception)\b/;
const WARN = /(?<![\w./-])(?:warn(?:ing|ings)?|deprecat(?:ed|ion))(?!\w|[./-]\w)|DeprecationWarning|⚠/i;

const BENIGN = /\b(?:0|no|zero|without)\s+(?:errors?|failures?|failed|warnings?|problems?|exceptions?)\b|\b(?:errors?|failures?|failed|warnings?|exceptions?)\s*[:=]\s*0\b/gi;
const PASS_LINE = /^\s*(?:[✓✔√]|PASS(?:ED)?\b|ok\b)|\.\.\. ok$/;

const FAIL_LINE = /^\s*(?:[✖✗✘]|×\s|FAIL(?:ED)?\b|not ok\b)/;

const HTTP_5XX = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+(?:\s+HTTP\/[\d.]+)?"?\s+(?:->\s*|→\s*)?5\d\d\b|\b(?:status(?:[_ ]?code)?|http[_ ]?status|HTTP(?:\/[\d.]+)?)["']?\s*[=: ]\s*["']?5\d\d\b/i;

export function severityOf(line) {
  if (PASS_LINE.test(line)) return 0;
  if (FAIL_LINE.test(line)) return 2;
  const l = line.replace(BENIGN, ' ');
  return ERR_A.test(l) || ERR_B.test(l) || HTTP_5XX.test(l) ? 2 : WARN.test(l) ? 1 : 0;
}

const T_UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const T_HEX = /\b(?:0x[0-9a-f]+|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,})\b/gi;
const T_NUM = /\d+(?:[.,:/-]\d+)*/g;

export function templateOf(line) {

  return line.replace(T_UUID, '#').replace(T_HEX, '#').replace(T_NUM, '#').replace(/\s+/g, ' ').replace(/([[(<]) #/g, '$1#').trim();
}

const NAME_TOKEN = /[\p{L}\d#][/._=:@-]+[\p{L}\d#]|^[~.]{0,2}\/[\p{L}\d#_]|^\[(?=[^\]]*\p{Ll})[^\]\s]+\]:?$/u;
export function formOf(tpl) {
  return tpl
    .replace(/"[^"]*"|`[^`]*`|(?<![\p{L}\d])'[^']*'(?![\p{L}\d])/gu, '§')
    .split(' ')
    .map((w) => (NAME_TOKEN.test(w) ? '§' : w))
    .join(' ');
}

function lettersIn(s) {
  let n = 0;
  for (const m of s.matchAll(/\p{L}+/gu)) n += m[0].length;
  return n;
}

const clip = (s, max = CLIP) => (s.length > max + 40 ? `${s.slice(0, max)}…[+${s.length - max} chars]` : s);
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

export function stripJsonSpace(src) {
  let out = '';
  let from = 0;
  let inStr = false;
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (inStr) {
      if (c === 92) i++;
      else if (c === 34) inStr = false;
    } else if (c === 34) inStr = true;
    else if (c === 32 || c === 10 || c === 13 || c === 9) {
      out += src.slice(from, i);
      from = i + 1;
    }
  }
  return out + src.slice(from);
}

const MARK = '\\u0001';
const NUM_AT = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const asIs = (t) => t;
const unmarkNums = (t) => t.replace(/"\\u0001(-?\d[\d.eE+-]*)"/g, '$1').replace(/\\u0001|\u0001/g, '');

function decimalOf(x) {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(x);
  if (!m) return null;
  let digits = (m[2] + (m[3] || '')).replace(/^0+/, '');
  let exp = Number(m[4] || 0) - (m[3] || '').length;
  const zeros = /0+$/.exec(digits);
  if (zeros) {
    digits = digits.slice(0, -zeros[0].length);
    exp += zeros[0].length;
  }
  return digits ? `${m[1]}${digits}e${exp}` : `${m[1]}0`;
}

export function readJson(src, keepForm = false) {
  let v;
  try {
    v = JSON.parse(src);
  } catch {
    return undefined;
  }
  const s = stripJsonSpace(src);
  if (JSON.stringify(v) === s) return { v, unmark: asIs };
  if (s.includes(MARK)) return undefined;

  let out = '';
  let from = 0;
  let marked = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 34) {
      const at = i;
      let esc = false;
      for (i++; i < s.length && s.charCodeAt(i) !== 34; i++) {
        if (s.charCodeAt(i) === 92) {
          esc = true;
          i++;
        }
      }
      if (esc) {
        out += s.slice(from, at) + JSON.stringify(JSON.parse(s.slice(at, i + 1)));
        from = i + 1;
      }
    } else if (c === 45 || (c >= 48 && c <= 57)) {
      NUM_AT.lastIndex = i;
      const lit = NUM_AT.exec(s)[0];
      const canon = String(Number(lit));
      if (canon !== lit) {
        const keep = keepForm || decimalOf(lit) !== decimalOf(canon);
        out += s.slice(from, i) + (keep ? `"${MARK}${lit}"` : canon);
        from = i + lit.length;
        marked ||= keep;
      }
      i += lit.length - 1;
    }
  }
  const text = out + s.slice(from);
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  return JSON.stringify(v) === text ? { v, unmark: marked ? unmarkNums : asIs } : undefined;
}

const ERR_G = new RegExp(ERR_A.source, 'gi');
function rareErrors(raw) {
  const words = raw.map((s) => {
    const set = new Set();
    const t = (s.length > 4000 ? s.slice(0, 4000) : s).replace(BENIGN, ' ');
    for (const m of t.matchAll(ERR_G)) set.add(m[0]);
    if (ERR_B.test(t)) set.add('…Error');
    return set;
  });
  const df = new Map();
  for (const set of words) for (const w of set) df.set(w, (df.get(w) || 0) + 1);
  const limit = Math.max(2, Math.floor(raw.length * 0.01));
  const hits = [];
  words.forEach((set, i) => {
    let best = Infinity;
    for (const w of set) best = Math.min(best, df.get(w));
    if (best <= limit) hits.push([best, i]);
  });
  return hits.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((h) => h[1]);
}

const CUT_GAIN = 2000;
const UNIT_CLIP = 1000;
const budgetFor = (total) => Math.min(6000, Math.max(800, Math.round(total * 0.15)));

function select(units, raw, { noun, minLetters = 3, flagMax = 25, extra = [], forms = false }) {
  const n = units.length;
  const state = new Uint8Array(n);
  const notes = new Map();
  const size = (i) => Math.min(units[i].length, UNIT_CLIP) + 1;
  let total = 0;
  for (let i = 0; i < n; i++) total += size(i);
  const budget = budgetFor(total);
  if (!tiny && total - budget < CUT_GAIN) return { state, notes, shown: n, picked: false };
  const flags = [...new Set([...extra, ...rareErrors(raw)])];
  const pinned = new Set(flags);

  const letters = tiny ? Math.max(minLetters, TINY_LETTERS) : minLetters;
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const t = templateOf(raw[i].length > 2000 ? raw[i].slice(0, 2000) : raw[i]);
    if (lettersIn(t) < letters) continue;
    const g = groups.get(t);
    if (g) g.push(i);
    else groups.set(t, [i]);
  }
  for (const idx of groups.values()) {
    if (idx.length < 4) continue;
    const drop = idx.slice(1, -1).filter((i) => !pinned.has(i));
    const note = drop.every((i) => units[i] === units[idx[0]]) ? `[… ${drop.length} more identical ${noun}]` : `[… ${drop.length} more ${noun}, only numbers/ids differ]`;
    const gain = drop.reduce((s, i) => s + size(i), 0) - note.length - 1;
    if (drop.length < 2 || gain <= 0) continue;
    for (const i of drop) state[i] = 1;
    notes.set(idx[0], note);
  }

  if (forms && !tiny) {
    const byForm = new Map();
    for (let i = 0; i < n; i++) {
      if (state[i] || pinned.has(i)) continue;
      const f = formOf(templateOf(raw[i].length > 400 ? raw[i].slice(0, 400) : raw[i]));
      const g = byForm.get(f);
      if (g) g.push(i);
      else byForm.set(f, [i]);
    }
    for (const idx of byForm.values()) {
      if (idx.length < 10) continue;
      const drop = idx.slice(4, -2).filter((i) => !notes.has(i));
      const note = `[… ${drop.length} more ${noun}, only names/numbers differ]`;
      const gain = drop.reduce((s, i) => s + size(i), 0) - note.length - 1;
      if (drop.length < 2 || gain <= 0) continue;
      for (const i of drop) state[i] = 1;
      notes.set(idx[3], notes.has(idx[3]) ? `${notes.get(idx[3])}\n${note}` : note);
    }
  }

  const kept = [];
  let chars = 0;
  for (let i = 0; i < n; i++) {
    if (state[i]) continue;
    kept.push(i);
    chars += size(i);
  }

  const picked = !tiny && chars > budget;
  if (picked) {
    const want = new Set();
    let used = 0;
    for (const i of flags) {
      if (state[i] || want.size >= flagMax || (want.size && used > budget * 0.35)) continue;
      want.add(i);
      used += size(i);
    }
    used = 0;
    for (let k = 0; k < kept.length; k++) {
      used += size(kept[k]);
      if (k >= 3 && used > budget * 0.5) break;
      want.add(kept[k]);
    }
    used = 0;
    for (let k = kept.length - 1; k >= 0; k--) {
      used += size(kept[k]);
      if (k < kept.length - 1 && used > budget * 0.15) break;
      want.add(kept[k]);
    }
    for (const i of kept) if (!want.has(i)) state[i] = 2;
  }
  let shown = 0;
  for (let i = 0; i < n; i++) if (!state[i]) shown++;
  return { state, notes, shown, picked };
}

function renderUnits(n, { state, notes }, lineOf, noun, many) {
  const out = [];
  let gap = 0;
  const flush = () => {
    if (gap) out.push(`[… ${plural(gap, noun, many)} omitted]`);
    gap = 0;
  };
  for (let i = 0; i < n; i++) {
    if (state[i] === 2) gap++;
    if (state[i]) continue;
    flush();
    out.push(lineOf(i));
    if (notes.has(i)) out.push(notes.get(i));
  }
  flush();
  return out;
}

// ---------- JSON ----------
const SIMPLE_KEY = /^[A-Za-z_][\w.$-]*$/;
const isPlainText = (v) => typeof v === 'string' && v.length > 0 && !/[",\\\u0000-\u001f]/.test(v) && v.trim() === v;
const fmtNum = (x) => (Number.isInteger(x) ? String(x) : String(Number(x.toPrecision(6))));
const fmtStat = (x) => String(Number(x.toPrecision(4)));

function numberStats(vals) {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const x of vals) {
    if (x < min) min = x;
    if (x > max) max = x;
    sum += x;
  }
  const mean = sum / vals.length;
  let sq = 0;
  for (const x of vals) sq += (x - mean) ** 2;
  return { min, max, mean, sd: Math.sqrt(sq / vals.length) };
}

const NUM_HEAD = 1;
const NUM_TAIL = 1;
function crushNumbers(arr, id) {
  const n = arr.length;
  const head = `${LIST}${id}: ${n} numbers`;
  const step = arr[1] - arr[0];
  if (arr.every((x, i) => i === 0 || Math.abs(x - arr[i - 1] - step) <= 1e-9 * Math.max(1, Math.abs(step)))) {
    const all = step === 0 ? `all equal to ${arr[0]}` : `evenly spaced: ${arr[0]}, ${arr[1]}, ${arr[2]}, … ${arr[n - 1]} (step ${fmtNum(step)})`;
    return { lines: [`${head}, ${all}`], total: n, shown: n, noun: 'numbers' };
  }
  const { min, max, mean, sd } = numberStats(arr);
  const sorted = [...arr].sort((a, b) => a - b);
  const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const up = arr.every((x, i) => i === 0 || x >= arr[i - 1]);
  const down = arr.every((x, i) => i === 0 || x <= arr[i - 1]);
  const lines = [`${head}${up ? ', sorted ascending' : down ? ', sorted descending' : ''} — min ${fmtNum(min)}, max ${fmtNum(max)}, mean ${fmtStat(mean)}, median ${fmtStat(median)}, sd ${fmtStat(sd)}`];
  const counts = new Map();
  for (const x of arr) counts.set(x, (counts.get(x) || 0) + 1);
  if (counts.size <= 8) lines.push(`values: ${[...counts].map(([v, c]) => `${v}×${c}`).join(', ')}`);

  lines.push(`first ${arr[0]}, last ${arr[n - 1]}`);
  let shown = NUM_HEAD + NUM_TAIL;
  if (sd > 0) {
    const far = [];
    for (let i = NUM_HEAD; i < n - NUM_TAIL; i++) if (Math.abs(arr[i] - mean) > 3 * sd) far.push(i);
    far.sort((a, b) => Math.abs(arr[b] - mean) - Math.abs(arr[a] - mean));
    const top = far.slice(0, 12).sort((a, b) => a - b);
    if (top.length) lines.push(`outliers >3 sd${far.length > top.length ? `, ${top.length} most extreme of ${far.length}` : ''} (index:value): ${top.map((i) => `${i}:${arr[i]}`).join(', ')}`);
    shown += top.length;
  }
  return { lines, total: n, shown: Math.min(shown, n), noun: 'numbers' };
}

function crushStrings(arr, id) {
  const units = arr.map((s) => JSON.stringify(s));
  const sel = select(units, arr, { noun: 'strings', flagMax: 15, forms: true });
  if (sel.shown === arr.length) return null;
  const head = `${LIST}${id}: ${arr.length} strings, ${sel.shown} shown, one per line`;
  return { lines: [head, ...renderUnits(arr.length, sel, (i) => clip(units[i], UNIT_CLIP), 'string')], total: arr.length, shown: sel.shown, noun: 'strings', picked: sel.picked };
}

function crushItems(arr, id) {
  const units = arr.map((x) => JSON.stringify(x));
  const sel = select(units, units, { noun: 'items', flagMax: 15 });
  if (sel.shown === arr.length) return null;
  const kinds = new Map();
  for (const x of arr) {
    const k = x === null ? 'null' : Array.isArray(x) ? 'array' : typeof x;
    kinds.set(k, (kinds.get(k) || 0) + 1);
  }
  const mix = kinds.size > 1 ? ` (${[...kinds].map(([k, c]) => `${c} ${k}`).join(', ')})` : '';
  const head = `${LIST}${id}: ${arr.length} items${mix}, ${sel.shown} shown, one JSON value per line`;
  return { lines: [head, ...renderUnits(arr.length, sel, (i) => clip(units[i], UNIT_CLIP), 'item')], total: arr.length, shown: sel.shown, noun: 'items', picked: sel.picked };
}

function flattenRow(r, out = {}, prefix = '', depth = 0) {
  for (const [k, v] of Object.entries(r)) {
    const size = isObj(v) ? Object.keys(v).length : 0;
    if (size > 0 && size <= 12 && depth < 2) {
      if (!flattenRow(v, out, `${prefix}${k}.`, depth + 1)) return null;
    } else {
      if (prefix + k in out) return null;
      out[prefix + k] = v;
    }
  }
  return out;
}

function columnSummary(rows, k) {
  const vals = rows.filter((r) => k in r).map((r) => r[k]);
  if (!vals.length) return null;
  if (vals.every((v) => typeof v === 'number')) {
    const { min, max, mean } = numberStats(vals);
    return `${k}: min ${fmtNum(min)}, max ${fmtNum(max)}, mean ${fmtNum(mean)}`;
  }
  const counts = new Map();
  for (const v of vals) {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    counts.set(s, (counts.get(s) || 0) + 1);
    if (counts.size > 8) return null;
  }
  const top = [...counts].sort((a, b) => b[1] - a[1]).map(([v, c]) => `${clip(v, 40)}×${c}`);
  return `${k}: ${top.join(', ')}`;
}

function unusualRows(arr, cols) {
  const n = arr.length;
  const flagged = [];
  const far = [];
  for (const k of cols) {
    const vals = arr.map((r) => r[k]);
    if (vals.every((v) => typeof v === 'number')) {
      const { mean, sd } = numberStats(vals);
      if (sd > 0) vals.forEach((v, i) => Math.abs(v - mean) > 3 * sd && far.push([Math.abs(v - mean) / sd, i]));
      continue;
    }
    if (!vals.every((v) => v === null || typeof v === 'string' || typeof v === 'boolean')) continue;
    const where = new Map();
    for (let i = 0; i < n && where.size <= 8; i++) {
      const w = where.get(vals[i]);
      if (w) w.push(i);
      else where.set(vals[i], [i]);
    }
    if (where.size > 8) continue;
    for (const idx of where.values()) if (idx.length <= Math.max(1, Math.floor(n * 0.02))) flagged.push(...idx.slice(0, 2));
  }
  far.sort((a, b) => b[0] - a[0]);
  flagged.push(...far.slice(0, 10).map((f) => f[1]));
  return flagged;
}

function crushRows(src, id) {
  const n = src.length;
  const flat = src.map((r) => flattenRow(r));
  const nested = flat.every(Boolean) && flat.some((r, i) => Object.keys(r).length !== Object.keys(src[i]).length || Object.keys(r).some((k) => !(k in src[i])));
  const arr = flat.every(Boolean) ? flat : src;
  const keys = [];
  const seen = new Set();
  for (const r of arr) {
    for (const k of Object.keys(r)) {
      if (seen.has(k)) continue;
      if (!SIMPLE_KEY.test(k) || keys.length >= 60) return null;
      seen.add(k);
      keys.push(k);
    }
  }
  if (keys.length < 2 || arr.some((r) => Object.keys(r).length < keys.length * 0.5)) return null;

  const first = Object.fromEntries(keys.map((k) => [k, JSON.stringify(arr[0][k])]));
  const same = keys.filter((k) => arr.every((r) => k in r && JSON.stringify(r[k]) === first[k]));
  const cols = keys.filter((k) => !same.includes(k));
  if (!cols.length) return { lines: [`${LIST}${id}: ${n} identical objects, each: ${JSON.stringify(src[0])}`], total: n, shown: n, noun: 'rows' };
  const text = cols.map((k) => arr.every((r) => isPlainText(r[k])));
  const units = arr.map((r) => cols.map((k, i) => (!(k in r) ? '' : text[i] ? r[k] : JSON.stringify(r[k]))).join(','));
  const flagged = n >= 20 ? unusualRows(arr, cols) : [];

  const sel = select(units, units, { noun: 'rows', minLetters: 12, extra: flagged });
  const cut = sel.shown < n;
  const lines = [
    `${LIST}${id}: ${n} rows${cut ? `, ${sel.shown} shown` : ''}; first line = column keys${nested ? ' ("a.b" = key b inside object a)' : ''}, then one row per line: comma-separated JSON values, empty = key absent, ":text" columns are plain strings without quotes${cut ? ', "#" = position in the original array' : ''}`,
  ];
  if (same.length) lines.push(`same in every row: ${same.map((k) => `${k}=${first[k]}`).join(', ')}`);
  lines.push((cut ? '#,' : '') + cols.map((k, i) => (text[i] ? `${k}:text` : k)).join(','));
  lines.push(...renderUnits(n, sel, (i) => (cut ? `${i},${clip(units[i], UNIT_CLIP)}` : units[i]), 'row'));
  if (cut) {
    const sums = cols
      .slice(0, 16)
      .map((k) => columnSummary(arr, k))
      .filter(Boolean);
    if (sums.length) lines.push(`columns over all ${n} rows — ${sums.join('; ')}`);
  }
  return { lines, total: n, shown: sel.shown, noun: 'rows', table: true, picked: sel.picked };
}

const ENTRIES_MIN = 20;
function crushEntries(obj, id) {
  const keys = Object.keys(obj);
  const units = keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(obj[k])}`);
  const sel = select(units, units, { noun: 'entries', flagMax: 15 });
  if (sel.shown === keys.length) return null;
  const head = `${LIST}${id}: object with ${keys.length} keys, ${sel.shown} shown, one "key":value per line`;
  return { lines: [head, ...renderUnits(keys.length, sel, (i) => clip(units[i], UNIT_CLIP), 'entry', 'entries')], total: keys.length, shown: sel.shown, noun: 'entries', picked: sel.picked };
}

function crushArray(arr, id) {

  if (arr.length >= 100 && arr.every((x) => typeof x === 'number' && Number.isFinite(x))) return JSON.stringify(arr).length >= (tiny ? TINY_NUMS : 2000) ? crushNumbers(arr, id) : null;
  if (arr.length >= 20 && arr.every((x) => typeof x === 'string')) return crushStrings(arr, id);
  if (arr.length >= 8 && arr.every(isObj)) return crushRows(arr, id) || (arr.length >= 20 ? crushItems(arr, id) : null);
  return arr.length >= 20 ? crushItems(arr, id) : null;
}

function crushJsonValue(v, label, arrayLabel = `${label} array`) {
  const lists = [];
  const walk = (x) => {
    if (Array.isArray(x)) {
      const r = crushArray(x, lists.length + 1);
      if (!r) return x.map(walk);
      lists.push(r);
      return `${LIST}${lists.length}`;
    }
    if (isObj(x)) {
      const before = lists.length;
      const entries = Object.entries(x);
      const out = Object.fromEntries(entries.map(([k, val]) => [k, walk(val)]));
      if (lists.length !== before || entries.length < ENTRIES_MIN) return out;
      const r = crushEntries(x, lists.length + 1);
      if (!r) return out;
      lists.push(r);
      return `${LIST}${lists.length}`;
    }
    return x;
  };
  const root = walk(v);

  if (!lists.length) return { kind: 'json', lossy: false, what: `${label} with layout whitespace removed, nothing left out`, body: JSON.stringify(v) };

  const single = root === `${LIST}1` && lists.length === 1;
  const parts = root === `${LIST}1` ? [] : [JSON.stringify(root)];
  for (const l of lists) parts.push(...l.lines);
  if (single) parts[0] = parts[0].slice(`${LIST}1: `.length);
  const cut = lists.filter((l) => l.shown < l.total);
  const counts = cut.map((l) => `${l.shown} of ${l.total} ${l.noun}`).join('; ');

  const what = cut.length
    ? single
      ? [arrayLabel === `${label} array` ? '' : arrayLabel, cut[0].picked ? `first, last, unusual and error ${cut[0].noun} kept` : ''].filter(Boolean).join(', ')
      : `${label} shown compactly, long arrays cut down to their first, last, unusual and error items (${counts}); "${LIST}N" in the first line stands for the list written below it`
    : `${label} rewritten as ${lists.some((l) => l.table) ? 'tables' : 'summaries'} (${lists.map((l) => `${l.total} ${l.noun}`).join('; ')}), nothing left out; "${LIST}N" in the first line stands for the list written below it`;
  return { kind: 'json', lossy: cut.length > 0, what, body: parts.join('\n') };
}

function crushJson(text) {
  const src = text.trim();
  if (!/^[[{]/.test(src) || !/[\]}]$/.test(src) || src.includes(LIST)) return null;
  const r = readJson(src);
  if (!r) return null;
  const out = crushJsonValue(r.v, 'JSON');
  out.body = r.unmark(out.body);
  return out;
}

function crushJsonl(text) {
  if (text.includes(LIST)) return null;
  const lines = text.split('\n').filter((l) => l.trim());
  if (lines.length < 20 || !lines.every((l) => l.startsWith('{') && l.trimEnd().endsWith('}'))) return null;
  const rows = [];
  let unmark = asIs;
  for (const l of lines) {
    const r = readJson(l.trim());
    if (!r || !isObj(r.v)) return null;
    if (r.unmark !== asIs) unmark = r.unmark;
    rows.push(r.v);
  }
  const out = crushJsonValue(rows, 'JSON lines (one object per line)', 'JSON lines (one object per line)');
  out.body = unmark(out.body);
  return out;
}

const ONE_LINE = 240;
export function relayJson(text) {
  const src = String(text).trim();
  if (!/^[[{]/.test(src)) return null;
  try {
    JSON.parse(src);
  } catch {
    return null;
  }
  const s = stripJsonSpace(src);

  const close = new Map();
  const stack = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 34) for (i++; s.charCodeAt(i) !== 34; i++) if (s.charCodeAt(i) === 92) i++;
    if (c === 91 || c === 123) stack.push(i);
    else if (c === 93 || c === 125) close.set(stack.pop(), i);
  }

  const endOf = (i) => {
    const c = s.charCodeAt(i);
    if (c === 91 || c === 123) return close.get(i) + 1;
    let j = i;
    if (c === 34) {
      for (j++; s.charCodeAt(j) !== 34; j++) if (s.charCodeAt(j) === 92) j++;
      return j + 1;
    }
    while (j < s.length && s.charCodeAt(j) !== 44 && s.charCodeAt(j) !== 93 && s.charCodeAt(j) !== 125) j++;
    return j;
  };
  const out = [];
  const put = (i, end, pad, lead, tail) => {
    const c = s.charCodeAt(i);
    if (end - i <= ONE_LINE || (c !== 91 && c !== 123) || pad.length > 200) return out.push(pad + lead + s.slice(i, end) + tail);
    out.push(pad + lead + s[i]);
    for (let j = i + 1; j < end - 1; ) {
      let k = j;
      if (c === 123) k = endOf(j) + 1;
      const e = endOf(k);
      const more = s.charCodeAt(e) === 44;
      put(k, e, `${pad} `, s.slice(j, k), more ? ',' : '');
      j = more ? e + 1 : e;
    }
    out.push(pad + s[end - 1] + tail);
  };
  put(0, s.length, '', '', '');
  return out.join('\n');
}

const G_NUM = /^([^\s:][^:\n]*):(\d+):(.*)$/;
const G_PLAIN = /^([^\s:][^:\n]*):(.*)$/;
const G_SINGLE = /^([1-9]\d{0,6})([:-])(.*)$/;
const TIME_AFTER_NUM = /^\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?(?:\s|$)/;
const ISO_HOUR_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const looksLikePath = (p) => !ISO_HOUR_PREFIX.test(p) && /\p{L}/u.test(p) && (!/\s/.test(p) || /[/.]/.test(p));

const NUM_ROOM = 820;

const SEARCH_MIN = 1800;
const SEARCH_MAX = 3500;
const SEARCH_CLIP = 200;
const NOTE_ROOM = 240;

function trimContext(text, list) {
  let hits = 0;
  let ctx = 0;
  for (const f of list) for (const it of f.items) it.sep === ':' ? hits++ : ctx++;
  if (!hits || ctx < (hits + ctx) * 0.4) return null;
  const budget = Math.round(text.length * 0.5) - NOTE_ROOM;
  const cost = (it) => it.n.length + it.text.length + 5;
  let used = 0;
  const cands = [];
  for (const f of list) {
    f.show.clear();
    const label = f.single ? 'Single-file search' : f.path;
    used += label.length + 45; // " (3 matches, 5 of 12 context lines shown)"
    const at = f.items.filter((it) => it.sep === ':').map((it) => Number(it.n));
    f.items.forEach((it, i) => {
      if (it.sep === ':') {
        f.show.add(i);
        used += cost(it);
        return;
      }
      const n = Number(it.n);
      let d = Infinity;
      let before = false;
      for (const m of at) {
        if (Math.abs(m - n) < d) {
          d = Math.abs(m - n);
          before = n < m;
        }
      }
      cands.push({ f, i, d, before, c: cost(it) });
    });
  }
  if (used > budget) return null;
  cands.sort((a, b) => a.d - b.d || Number(b.before) - Number(a.before));
  let back = 0;
  for (const c of cands) {
    if (used + c.c > budget) continue;
    c.f.show.add(c.i);
    used += c.c;
    back++;
  }
  if (back === ctx) return null;
  const out = [];
  for (const f of list) {
    const k = f.items.length;
    const shown = f.show.size - f.hits;
    const label = f.single ? 'Single-file search' : f.path;
    out.push(`${label} (${plural(f.hits, 'match', 'matches')}${k > f.hits ? `, ${shown} of ${plural(k - f.hits, 'context line')} shown` : ''})`);
    f.items.forEach((it, i) => f.show.has(i) && out.push(`  ${it.n}${it.sep} ${it.text}`));
  }
  const what = `${list.length === 1 && list[0].single ? 'single-file search output' : 'search output grouped by file'}: all ${plural(hits, 'matching line')} kept, ${ctx - back} of ${plural(ctx, 'context line')} left out`;
  return { kind: 'search', lossy: true, what, body: out.join('\n') };
}

function parseSingleFileSearch(real) {
  let hits = 0;
  let ctx = 0;
  let prev = 0;
  let pairs = 0;
  let inc = 0;
  const items = [];
  const at = [];
  const loose = [];
  for (const l of real) {
    const m = G_SINGLE.exec(l);
    if (!m || (m[2] === ':' && m[1].length <= 2 && TIME_AFTER_NUM.test(m[3]))) {
      loose.push(l);
      continue;
    }
    const num = Number(m[1]);
    if (prev > 0) {
      pairs++;
      if (num > prev) inc++;
    }
    prev = num;
    if (m[2] === ':') {
      hits++;
      at.push(items.length);
    } else ctx++;
    items.push({ n: m[1], sep: m[2], text: m[3] });
  }
  if (hits < 6 || hits + ctx < real.length * 0.8 || pairs < 5 || inc < pairs * 0.85) return null;
  return { list: [{ path: '', single: true, items, at, show: new Set(), hits }], loose };
}

function crushSearch(text) {
  const lines = text.split('\n');
  const real = lines.filter((l) => l && l !== '--');
  if (real.length < 12) return null;
  let plain = 0;
  const seen = new Set();
  for (const l of real) {
    const m = G_NUM.exec(l);
    if (m && looksLikePath(m[1])) seen.add(m[1]);
    else {
      const p = G_PLAIN.exec(l);
      if (p && !/\s/.test(p[1]) && (p[1].includes('/') || /\.\w{1,6}$/.test(p[1]))) plain++;
    }
  }

  const ctxOf = (l) => {
    const re = /-(\d+)-/g;
    for (let m; (m = re.exec(l)) && m.index <= 300; re.lastIndex = m.index + 1) {
      const p = l.slice(0, m.index);
      if (seen.has(p)) return [l, p, m[1], l.slice(m.index + m[0].length)];
    }
    return null;
  };
  const parse = (l) => {
    const m = G_NUM.exec(l);
    const hit = m && looksLikePath(m[1]) ? m : null;
    const c = seen.size ? ctxOf(l) : null;

    if (c && (!hit || hit[1].startsWith(`${c[1]}-${c[2]}-`))) return { m: c, sep: '-' };
    return hit ? { m: hit, sep: ':' } : null;
  };
  let numbered = 0;
  if (seen.size) for (const l of real) if (parse(l)) numbered++;
  let withNum = numbered >= real.length * 0.7;
  let list;
  let loose = [];
  let singleFile = false;
  if (withNum || plain >= real.length * 0.85) {
    const files = new Map();
    let cur = null;
    for (const l of real) {
      const p = withNum ? parse(l) : { m: G_PLAIN.exec(l), sep: ':' };
      if (!p?.m) {
        loose.push(l);
        continue;
      }
      const { m, sep } = p;
      cur = m[1];
      let f = files.get(cur);
      if (!f) files.set(cur, (f = { path: cur, items: [], at: [], show: new Set(), hits: 0 }));
      if (sep === ':') {
        f.hits++;
        f.at.push(f.items.length);
      }
      f.items.push(withNum ? { n: m[2], sep, text: m[3] } : { n: '', sep, text: m[2] });
    }
    if (!withNum && files.size > real.length * 0.5) return null;
    list = [...files.values()];
  } else {
    const single = parseSingleFileSearch(real);
    if (!single) return null;
    list = single.list;
    loose = single.loose;
    withNum = true;
    singleFile = true;
  }

  const total = real.length - loose.length;
  const hitsAll = list.reduce((n, f) => n + f.hits, 0);
  const around = total - hitsAll;
  const budget = tiny
    ? Math.min(1100, Math.max(400, Math.round(text.length * 0.42) - NOTE_ROOM))
    : Math.min(SEARCH_MAX, budgetFor(text.length), Math.max(SEARCH_MIN, Math.round(text.length * 0.04)));
  const render = (cut) => {
    for (const f of list) f.show.clear();
    let shown = 0;
    let shownHits = 0;
    let used = 0;
    const take = (f, i) => {
      if (f.show.has(i)) return;
      f.show.add(i);
      shown++;
      if (f.items[i].sep === ':') shownHits++;
      used += Math.min(f.items[i].text.length, cut ? SEARCH_CLIP : CLIP) + f.items[i].n.length + 4;
    };
    let listed = list.length;
    let nums = 0;
    if (!cut) for (const f of list) f.items.forEach((_, i) => take(f, i));
    else {

      let headers = 0;
      listed = 0;
      for (const f of list) {
        const label = f.single ? 'Single-file search' : f.path;
        const h = label.length + (f.hits < f.items.length ? 34 : 14);
        if (listed >= 15 && headers + h > budget * 0.7) break;
        headers += h;
        listed++;
      }
      const multi = list.slice(0, listed).filter((f) => f.hits > 1).length;
      const per = withNum && multi ? Math.floor((Math.max(NUM_ROOM, budget * 0.25) / multi - 18) / 5) : 0;
      nums = per >= 3 ? Math.min(singleFile ? 20 : 10, per) : 0;
      const hints = nums ? multi * (18 + 5 * nums) : 0;
      let room = Math.max(tiny ? 300 : 600, budget - headers - hints);
      const flat = [];
      list.slice(0, listed).forEach((f) => f.at.forEach((i) => flat.push([f, i])));

      const hitsCost = flat.reduce((n, [f, i]) => n + Math.min(f.items[i].text.length, SEARCH_CLIP) + f.items[i].n.length + 4, 0);
      if (around && listed === list.length && hitsCost <= room + hints) {
        nums = 0;
        room += hints;
        for (const [f, i] of flat) take(f, i);
      } else {
        for (const x of rareErrors(flat.map(([f, i]) => f.items[i].text)).slice(0, 10)) take(...flat[x]);
        const rounds = singleFile ? Math.min(16, list[0].at.length) : PER_FILE;
        for (let round = 0; round < rounds && used < room; round++) {
          for (const f of list.slice(0, listed)) {
            if (used >= room) break;
            const k = f.at.length;
            let pick;
            if (singleFile) {
              const order = [0, k - 1];
              const step = Math.max(1, Math.floor(k / Math.min(14, k)));
              for (let idx = step; idx < k - 1; idx += step) order.push(idx);
              for (let idx = 1; idx < k - 1 && order.length < rounds; idx++) if (!order.includes(idx)) order.push(idx);
              pick = order[round];
            } else {
              pick = [0, k - 1, 1, 2, 3].filter((x, i, arr) => x >= 0 && x < k && arr.indexOf(x) === i)[round];
            }
            if (pick !== undefined) take(f, f.at[pick]);
          }
        }
      }

      if (around) {
        for (const f of list.slice(0, listed)) {
          for (const i of [...f.show]) {
            for (const j of [i - 1, i + 1]) {
              const it = f.items[j];
              if (used < room && it?.sep === '-' && Math.abs(Number(it.n) - Number(f.items[i].n)) === 1) take(f, j);
            }
          }
        }
      }
    }
    const out = [];
    let clipped = false;
    const show = (t) => {
      if (t.length > (cut ? SEARCH_CLIP : CLIP) + 40) clipped = true;
      return clip(t, cut ? SEARCH_CLIP : CLIP);
    };
    list.slice(0, listed).forEach((f) => {
      const k = f.items.length;
      if (!f.single && k === 1 && f.show.size === 1) {
        const it = f.items[0];
        out.push(`${f.path}:${withNum ? `${it.n}:` : ''}${show(it.text)}`);
        return;
      }
      const hidden = f.items.filter((it, i) => it.sep === ':' && !f.show.has(i));
      const label = f.single ? 'Single-file search' : f.path;
      let head = `${label} (${plural(f.hits, 'match', 'matches')}${f.hits < k ? ` + ${k - f.hits} context lines` : ''}`;
      if (hidden.length && nums) head += `${f.show.size ? '; others' : ''} at line${hidden.length > 1 ? 's' : ''} ${hidden.slice(0, nums).map((it) => it.n).join(', ')}${hidden.length > nums ? ', …' : ''}`;
      out.push(`${head})`);
      f.items.forEach((it, i) => f.show.has(i) && out.push(`  ${it.n}${withNum ? `${it.sep} ` : ''}${show(it.text)}`));
    });
    if (listed < list.length) {
      const rest = list.slice(listed);
      out.push(`[… and ${plural(rest.length, 'more file')} with ${plural(rest.reduce((n, f) => n + f.hits, 0), 'matching line')}]`);
    }
    out.push(...loose);
    return { out, shown, shownHits, listed, clipped };
  };
  if (tiny) {
    if (withNum && !loose.length) {
      const trimmed = trimContext(text, list);
      if (trimmed) return trimmed;
    }
    // Lossless file grouping for medium-sized multi-file grep outputs with repeated long paths
    if (!singleFile) {
      const lossless = render(false);
      if (!lossless.clipped && lossless.shown === total) {
        const body = lossless.out.join('\n');
        if (text.length - body.length >= 960 && body.length + NOTE_ROOM <= text.length * 0.75) {
          const what = `search output grouped by file (${plural(hitsAll, 'matching line')}${around ? ` + ${plural(around, 'context line')}` : ''} in ${plural(list.length, 'file')}), nothing left out`;
          return { kind: 'search', lossy: false, what, body };
        }
      }
    }
    // High-density medium grep (1.6-3 KB, >= 18 matches): allow sampled view if it halves the output
    if (text.length >= 1600 && hitsAll >= 18) {
      const sampled = render(true);
      const body = sampled.out.join('\n');
      if (sampled.shown < total && body.length + NOTE_ROOM <= text.length * 0.5) {
        const what = `${singleFile ? 'single-file search output' : 'search output grouped by file'}, ${sampled.shownHits} of ${hitsAll} matching lines${around ? ` and ${sampled.shown - sampled.shownHits} of ${plural(around, 'context line')}` : ''} shown`;
        return { kind: 'search', lossy: true, what, body };
      }
    }
    return null;
  }
  let r = render(false);
  const fullLen = r.out.join('\n').length;
  if (fullLen - budget >= CUT_GAIN || (fullLen > text.length * 0.72 && text.length - budget >= 1600)) r = render(true);
  const { out, shown, shownHits, clipped } = r;
  const label = singleFile ? 'single-file search output' : 'search output grouped by file';
  const what =
    shown < total
      ? `${label}, ${shownHits} of ${hitsAll} matching lines${around ? ` and ${shown - shownHits} of ${plural(around, 'context line')}` : ''} shown`
      : `${label} (${plural(hitsAll, 'matching line')}${around ? ` + ${plural(around, 'context line')}` : ''}${singleFile ? '' : ` in ${plural(list.length, 'file')}`}), nothing left out${clipped ? ' except the tails of very long lines' : ''}`;
  return { kind: 'search', lossy: shown < total || clipped, what, body: out.join('\n') };
}

// ---------- diff ----------
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const BULK = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|flake\.lock)$|\.min\.(?:js|css)$|\.map$|\.snap$/;
const HUNKS_PER_FILE = 12;
const DIFF_LINES = 600;
const DIFF_TIGHT = 8000;
const DIFF_METADATA = /^ [ \t]*(?:\/\/|#|\/\*+|\*)[ \t]*[\w-][\w -]{0,39}:[ \t]+\S/;
const DIFF_METADATA_LIMIT = 4;

function crushDiff(text) {
  const lines = text.split('\n');
  let hunks = 0;
  let hasBulk = false;
  let hasMinus = false;
  let hasPlus = false;
  let hasGit = false;
  for (const l of lines) {
    if (HUNK.test(l)) hunks++;
    else if (l.startsWith('diff --git ')) {
      hasGit = true;
      if (BULK.test(l.slice(l.lastIndexOf(' b/') + 3))) hasBulk = true;
    } else if (l.startsWith('--- ')) hasMinus = true;
    else if (l.startsWith('+++ ')) {
      hasPlus = true;
      if (BULK.test(l.slice(4).replace(/^b\//, ''))) hasBulk = true;
    }
  }
  const hasHeader = hasGit || (hasMinus && hasPlus);
  if (!hasHeader || hunks < 1) return null;
  if (hunks === 1 && !hasBulk && text.length < 1500) return null;
  const metadata = new Map();
  for (const line of lines) {
    if (line.length > 128 || !DIFF_METADATA.test(line)) continue;
    const key = line.trim();
    metadata.set(key, !metadata.has(key));
  }
  const first = diffBody(lines, 1, metadata);
  if (first.body.length > DIFF_TIGHT || first.body.length > text.length * 0.65) {
    const tight = diffBody(lines, 0, metadata);
    if (tight.body.length < first.body.length) return tight;
  }
  return first;
}

function diffBody(lines, ctx, metadata) {
  const out = [];
  let kept = 0;
  let file = null;
  let skipped = 0;
  let bulky = 0;
  let sameHdr = 0;
  let retainedMetadata = 0;
  const closeFile = () => {
    if (!file) return;
    if (file.bulkHunks) out.push(`[lock/generated file: ${plural(file.bulkHunks, 'hunk')}, +${file.add} −${file.del} lines not shown]`);
    else if (file.skip) out.push(`[… ${plural(file.skip, 'more hunk')} in this file not shown: +${file.add} −${file.del} lines]`);
    file = null;
  };
  const open = (path) => {
    closeFile();
    file = { path, bulk: BULK.test(path), hunks: 0, bulkHunks: 0, skip: 0, add: 0, del: 0 };
    if (file.bulk) bulky++;
  };
  for (let i = 0; i < lines.length; ) {
    const l = lines[i];
    const m = HUNK.exec(l);
    if (!m) {
      if (l.startsWith('diff --git ')) {
        open(l.slice(l.lastIndexOf(' b/') + 3));
        file.git = true;
      } else if (l.startsWith('+++ ') && (!file || (!file.git && lines[i - 1]?.startsWith('--- ')))) {
        open(l.slice(4).replace(/^b\//, ''));
      }

      const same = file?.git && (l === `--- a/${file.path}` || l === `+++ b/${file.path}`);
      if (same) sameHdr++;
      else if (!/^index [0-9a-f]+\.\.[0-9a-f]+/.test(l)) out.push(clip(l));
      i++;
      continue;
    }

    let oldLeft = m[1] === undefined ? 1 : Number(m[1]);
    let newLeft = m[2] === undefined ? 1 : Number(m[2]);
    const body = [];
    i++;
    while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
      const c = lines[i][0];
      if (c === '+') newLeft--;
      else if (c === '-') oldLeft--;
      else if (c === ' ' || lines[i] === '') {
        oldLeft--;
        newLeft--;
      } else if (c !== '\\') break;
      body.push(lines[i++]);
    }
    if (i < lines.length && lines[i].startsWith('\\')) body.push(lines[i++]);
    const changed = body.map((b) => b[0] === '+' || b[0] === '-' || b[0] === '\\');
    const add = body.filter((b) => b[0] === '+').length;
    const del = body.filter((b) => b[0] === '-').length;
    file ||= { path: '', bulk: false, hunks: 0, bulkHunks: 0, skip: 0, add: 0, del: 0 };
    if (file.bulk || ++file.hunks > HUNKS_PER_FILE || kept > DIFF_LINES) {
      if (file.bulk) file.bulkHunks++;
      else file.skip++;
      file.add += add;
      file.del += del;
      skipped++;
      continue;
    }
    out.push(clip(l));

    const isAdjacent = (k) => ctx && (changed[k - 1] || changed[k + 1]);
    const extra = metadata.size && file.path && !file.retainedMetadata && retainedMetadata < DIFF_METADATA_LIMIT
      ? body.findIndex((line, k) => line.length <= 128 && !changed[k] && !isAdjacent(k) && metadata.get(line.trim()))
      : -1;
    if (extra !== -1) {
      file.retainedMetadata = true;
      retainedMetadata++;
    }
    let gap = 0;
    let any = false;
    body.forEach((b, k) => {
      if (changed[k] || isAdjacent(k) || k === extra) {
        if (gap && any) out.push(` [… ${plural(gap, 'unchanged line')}]`);
        gap = 0;
        any = true;
        out.push(clip(b));
        kept++;
      } else gap++;
    });
  }
  closeFile();
  const what = `diff with unchanged context ${ctx ? 'trimmed to 1 line' : 'lines dropped (large diff; the "@@" lines still give the position)'}${retainedMetadata ? ', selected metadata comments kept in their hunks' : ''}${sameHdr ? ', the "---" / "+++" lines that only repeat the path of the "diff --git" line dropped' : ''}${skipped ? `, ${plural(skipped, 'hunk')} summarized (${bulky ? 'lock/generated files, and ' : ''}hunks beyond the first ${HUNKS_PER_FILE} of a file)` : ''}; every other added/removed line kept`;
  return { kind: 'diff', lossy: true, allChangesKept: skipped === 0, what, body: out.join('\n') };
}

function dropBlocks(s, tag) {
  const open = new RegExp(`<${tag}(?=[\\s>/])`, 'gi');
  const close = new RegExp(`</${tag}\\s*>`, 'gi');
  let out = '';
  let at = 0;
  for (;;) {
    open.lastIndex = at;
    const m = open.exec(s);
    if (!m) break;
    out += s.slice(at, m.index);
    close.lastIndex = m.index;
    const c = close.exec(s);
    if (!c) return out;
    at = c.index + c[0].length;
  }
  return out + s.slice(at);
}

function dropComments(s) {
  let out = '';
  let at = 0;
  for (;;) {
    const i = s.indexOf('<!--', at);
    if (i < 0) break;
    out += s.slice(at, i);
    const j = s.indexOf('-->', i + 4);
    if (j < 0) return out;
    at = j + 3;
  }
  return out + s.slice(at);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', middot: '·', bull: '•' };
const decodeEntities = (s) =>
  s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, e) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all;
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
const BLOCK_TAGS = new Set('p div section article header footer main nav aside ul ol table tr form blockquote pre figure figcaption dl dt dd br hr address details summary fieldset option'.split(' '));
const attrOf = (tag, name) => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim() : '';
};

const TAG_MAX = 20_000;
function tagEnd(s, from) {
  const stop = Math.min(s.length, from + TAG_MAX);
  let eq = false;
  for (let k = from; k < stop; k++) {
    const c = s.charCodeAt(k);
    if (c === 62) return k;
    if (eq && (c === 34 || c === 39)) {
      const e = s.indexOf(s[k], k + 1);
      if (e < 0 || e >= stop) break;
      k = e;
      eq = false;
    } else if (c === 61) eq = true;
    else if (c > 32) eq = false;
  }
  return s.indexOf('>', from);
}

const ANCHOR_MARK = /^(?:¶|#|§|🔗)$/u;
const LINK_ONCE_MIN = 300;
const CELL_ONE_LINE = 300;

const sameAsUrl = (label, url) => label.replace(/\/$/, '') === url.replace(/^mailto:/i, '').replace(/\/$/, '');

function tagsToText(s, once = false) {
  let out = '';
  let at = 0;
  let saved = 0;
  const links = [];
  const seen = new Set();

  const newTable = () => ({ cellAt: -1, cellEnd: -1, rowAt: -1, rowEnd: -1 });
  const tables = [];
  let tb = newTable();
  const closeCell = () => {
    if (tb.cellAt < 0) return;

    const cell = out.slice(tb.cellAt);
    const flat = cell.length <= CELL_ONE_LINE && cell.includes('\n') ? cell.replace(/\s*\n\s*/g, ' ').trim() : cell.trim();
    if (flat !== cell) out = out.slice(0, tb.cellAt) + flat;
    out += ' | ';
    tb.cellEnd = out.length;
    tb.cellAt = -1;
  };

  const closeRow = () => {
    closeCell();
    if (tb.cellEnd < 0) return false;
    if (!out.slice(tb.cellEnd).trim()) out = out.slice(0, tb.cellEnd - 3);
    out += '\n';
    tb.rowEnd = out.length;
    tb.cellEnd = -1;
    return true;
  };
  for (;;) {
    const i = s.indexOf('<', at);
    if (i < 0) break;
    const c = s.charCodeAt(i + 1);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 47 || c === 33)) {
      out += s.slice(at, i + 1);
      at = i + 1;
      continue;
    }
    const j = tagEnd(s, i + 1);
    if (j < 0) break;
    out += s.slice(at, i);
    at = j + 1;
    const tag = s.slice(i + 1, Math.min(j, i + 2000));
    const closing = tag[0] === '/';
    const name = /^\/?([a-zA-Z][a-zA-Z0-9]*)/.exec(tag)?.[1]?.toLowerCase();
    if (!name) continue;
    if (/^h[1-6]$/.test(name)) out += closing ? '\n' : `\n${'#'.repeat(Number(name[1]))} `;
    else if (name === 'li') out += closing ? '' : '\n- ';
    else if (name === 'td' || name === 'th') {
      closeCell();
      if (!closing) {
        const from = tb.cellEnd >= 0 ? tb.cellEnd : tb.rowAt;
        if (from >= 0 && !out.slice(from).trim()) out = out.slice(0, from);
        tb.cellAt = out.length;
      }
    } else if (name === 'tr') {
      if (!closeRow()) {
        if (closing && tb.rowAt >= 0 && !out.slice(tb.rowAt).trim()) out = out.slice(0, tb.rowAt);
        else if (!closing && tb.rowEnd >= 0 && !out.slice(tb.rowEnd).trim()) out = out.slice(0, tb.rowEnd);
        else {
          out += '\n';
          if (closing) tb.rowEnd = out.length;
        }
      }
      tb.rowAt = closing ? -1 : out.length;
    } else if (name === 'a') {
      if (!closing) {
        const h = attrOf(tag, 'href');
        links.push({ at: out.length, self: h[0] === '#', url: h && !/^(#|javascript:)/i.test(h) && h.length <= 200 ? h : '' });
      } else {
        const l = links.pop();
        if (!l) continue;
        const label = out.slice(l.at).trim();
        if (l.self && ANCHOR_MARK.test(label)) out = out.slice(0, l.at);
        else if (l.url && !sameAsUrl(label, l.url)) {
          const key = `${label}\n${l.url}`;
          if (once && seen.has(key)) saved += l.url.length + 3;
          else {
            seen.add(key);
            out += ` (${l.url})`;
          }
        }
      }
    } else if (name === 'img') {
      const alt = attrOf(tag, 'alt');
      if (alt) out += `[image: ${alt}]`;
    } else if (BLOCK_TAGS.has(name)) {
      if (name === 'table') {
        if (closing) {
          closeRow();
          tb = tables.pop() ?? newTable();
        } else {
          tables.push(tb);
          tb = newTable();
        }
      }
      out += '\n';
    }
  }
  out += s.slice(at);
  const lines = [];
  let inList = false;
  for (const l of decodeEntities(out).split('\n')) {
    const t = l.replace(/[ \t\u00a0]+/g, ' ').trim();
    const last = lines[lines.length - 1];
    if (!t) {
      if (last && last !== '-') lines.push('');
    } else if (last === '-' && t[0] !== '-') lines[lines.length - 1] = `- ${t}`;
    else {
      if (t === '-' || t.startsWith('- ')) {
        if (inList && last === '') lines.pop();
        inList = true;
      } else if (!last) inList = false;
      lines.push(t);
    }
  }
  return { text: lines.join('\n').trim(), saved };
}

function closeOf(s, name, from) {
  const re = new RegExp(`<(/?)${name}(?=[\\s>/])`, 'gi');
  re.lastIndex = from + 1;
  let depth = 1;
  for (let m; (m = re.exec(s)); ) {
    if (!m[1]) depth++;
    else if (--depth === 0) {
      const e = s.indexOf('>', m.index);
      return e < 0 ? s.length : e + 1;
    }
  }
  return -1;
}

function innerOfRole(s, role) {
  const m = new RegExp(`<([a-z][a-z0-9]*)\\b[^<>]{0,1000}?\\brole\\s*=\\s*["']?${role}\\b`, 'i').exec(s);
  if (!m) return null;
  const end = closeOf(s, m[1], m.index);
  return end < 0 ? null : s.slice(m.index, end);
}

const LANDMARK = /<(nav|aside|footer)(?=[\s>])|<([a-z][a-z0-9]*)\b[^<>]{0,1000}?\brole\s*=\s*["']?(?:navigation|complementary|contentinfo|search)\b/gi;
function dropLandmarks(s) {
  let out = '';
  let at = 0;
  LANDMARK.lastIndex = 0;
  for (let m; (m = LANDMARK.exec(s)); ) {
    const end = closeOf(s, m[1] ?? m[2], m.index);
    if (end < 0) continue;
    out += `${s.slice(at, m.index)}\n`;
    at = end;
    LANDMARK.lastIndex = end;
  }
  return at ? out + s.slice(at) : s;
}

function innerOf(s, tag) {
  const m = new RegExp(`<${tag}(?=[\\s>])`, 'i').exec(s);
  if (!m) return null;
  const end = s.toLowerCase().lastIndexOf(`</${tag}`);
  return end > m.index ? s.slice(m.index, end) : null;
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
function titled(title, body) {
  if (!title) return body;
  if (!body) return `Title: ${title}`;
  const h = /^# ([^\n]+)/.exec(body)?.[1];
  const k = h && h.length >= 4 ? title.indexOf(h) : -1;

  const whole = k >= 0 && !(k > 0 && WORD_CHAR.test(title[k - 1])) && !WORD_CHAR.test(title[k + h.length] ?? '');
  return whole ? `# ${title}${body.slice(h.length + 2)}` : `Title: ${title}\n\n${body}`;
}

function pageText(html) {
  let s = dropComments(html);
  for (const t of ['script', 'style', 'noscript', 'svg', 'template', 'iframe']) s = dropBlocks(s, t);
  const found = /<title[^>]{0,200}>([^<]{1,300})<\/title/i.exec(s.slice(0, 20_000))?.[1];
  const title = found ? decodeEntities(found).replace(/\s+/g, ' ').trim() : '';
  s = dropBlocks(s, 'head');
  const full = tagsToText(s).text;
  const enough = (p) => p.length < full.length && (p.length >= 1500 || p.length >= full.length * 0.5);

  let src = innerOf(s, 'article') ?? innerOf(s, 'main') ?? innerOfRole(s, 'main');
  let part = src === null ? '' : tagsToText(src).text;
  if (!enough(part)) {

    src = dropLandmarks(s);
    part = src === s ? '' : tagsToText(src).text;
  }
  const main = enough(part);
  return { title, body: main ? part : full, skipped: main ? full.length - part.length : 0, src: main ? src : s };
}

function linksOnce(page) {
  const r = tagsToText(page.src, true);
  return r.saved >= LINK_ONCE_MIN ? r.text : null;
}

export function htmlToText(html, { once = false } = {}) {
  const page = pageText(html);
  const slim = once ? linksOnce(page) : null;
  return { text: titled(page.title, slim ?? page.body), skipped: page.skipped, once: slim !== null };
}

const TPL_BUILD = /\{%-?\s*\w+[^%]*%\}|<%[=\-#]?\s|<\?(?:php\b|=)|\{\{\s*[#/>^]|\{[#/:@][a-z]+\b|\s\*ng[A-Z]\w*=/g;
const TPL_LIVE = /\{\{[^{}]*\}\}|\s(?:v-(?:if|for|model|show|bind|on|else|else-if|html|slot|text)\b|\(\w[\w.]*\)=|\[\w[\w.]*\]=|:[\w-]+=|@[\w.-]+=|on:\w+=|bind:\w+=)/g;
function isTemplateSource(t, whole) {
  if (/^<template[\s>]|^<script\b[^>]*\bsetup\b/i.test(t)) return true;

  let s = dropComments(t);
  for (const tag of ['script', 'style', 'pre', 'code', 'textarea']) s = dropBlocks(s, tag);
  const build = (s.match(TPL_BUILD) || []).length;
  if (build >= 2) return true;
  return !whole && build + (s.match(TPL_LIVE) || []).length >= 3;
}

const PAGE_TEXT_MIN = 40;

function crushHtml(text) {
  const t = text.trimStart();
  if (t[0] !== '<') return null;
  const whole = /<!doctype html|<html[\s>]/i.test(t.slice(0, 3000));
  if (!whole && (t.match(/<\/(?:div|p|span|a|li|td|tr|h[1-6]|section|ul|table)>/gi) || []).length < 30) return null;
  if (isTemplateSource(t, whole)) return null;
  const page = pageText(text);
  const { skipped } = page;
  const body = titled(page.title, page.body);

  if (page.body.replace(/\s+/g, '').length < PAGE_TEXT_MIN) {
    if (!whole || tiny) return null;
    const scripts = (text.match(/<script\b/gi) || []).length;
    const why = scripts ? `${plural(scripts, 'script')}, probably filled in by JavaScript in the browser` : 'only markup and styles';
    return { kind: 'html', lossy: true, what: `HTML page with almost no visible text (${why}); markup left out`, body };
  }
  const left = skipped ? `; menus, sidebars and footer left out (${skipped.toLocaleString('en-US')} chars of text)` : '';

  const p = body.length >= PROSE_MID ? crushProse(body, { page: true }) : null;
  if (p) {
    const what = `HTML page converted to plain text (links kept as "text (url)"${left}), then ${p.what.replaceAll('in the saved file', 'in the page-text file')}`;
    return { kind: 'html', lossy: true, what, body: p.body, saved: wrapLong(body) };
  }

  const slim = linksOnce(page);
  const what = `HTML converted to plain text: links kept as "text (url)"${slim === null ? '' : ', the url of a repeated link shown once'}${left}`;
  return { kind: 'html', lossy: true, what, body: slim === null ? body : titled(page.title, slim) };
}

const PATH_TIGHT = /^(?:\.{1,2}\/|\/|~\/)?(?:[\w@.+~%=,()[\]-]+\/)*[\w@.+~%=,()[\]-]+\/?$/;
const PATH_LOOSE = /^(?:\.{1,2}\/|\/|~\/)[^:\n]*$/;

function extsOf(names) {
  const ext = new Map();
  for (const x of names) {
    const e = /\.[\w-]{1,8}$/.exec(x)?.[0] || '(no extension)';
    ext.set(e, (ext.get(e) || 0) + 1);
  }
  return [...ext].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([e, c]) => `${e}×${c}`).join(', ');
}

function crushPaths(text) {
  const lines = text.split('\n').filter(Boolean);
  if (lines.length < 40) return null;
  let ok = 0;
  let slashes = 0;
  for (const l of lines) {
    if (l.length < 300 && (PATH_TIGHT.test(l) || PATH_LOOSE.test(l))) ok++;
    if (l.includes('/')) slashes++;
  }
  if (ok < lines.length * 0.92 || slashes < lines.length * 0.6) return null;

  const groups = [];
  const byDir = new Map();
  let moved = false;
  for (const l of lines) {
    const cut = l.endsWith('/') ? -1 : l.lastIndexOf('/');
    const dir = cut < 0 ? null : l.slice(0, cut + 1);
    const g = dir === null ? null : byDir.get(dir);
    if (g) {
      if (groups[groups.length - 1] !== g) moved = true;
      g.names.push(l.slice(cut + 1));
      continue;
    }
    const made = { dir, names: [dir === null ? l : l.slice(cut + 1)] };
    groups.push(made);
    if (dir !== null) byDir.set(dir, made);
  }
  const big = lines.length > 300;

  let limit = Infinity;
  if (big) {
    const budget = budgetFor(text.length);
    const multi = groups.filter((g) => g.dir !== null && g.names.length > 1).slice(0, 80);
    const cost = (k) => multi.reduce((s, g) => s + g.dir.length + 8 + g.names.slice(0, k).reduce((a, x) => a + x.length + 2, 0) + (g.names.length > k ? 36 : 0), 0);
    limit = 12;
    while (limit > 0 && cost(limit) > budget && (limit > 3 || cost(limit) > text.length * 0.2)) limit--;
  }
  const out = [];
  let shown = 0;
  let restPaths = 0;
  const restTop = new Map();
  for (const g of groups) {
    if (g.dir === null || g.names.length === 1 || g.names.some((x) => x.includes(', '))) {
      for (const x of g.names) out.push((g.dir || '') + x);
      shown += g.names.length;
      continue;
    }
    if (big && out.length >= 80) {
      restPaths += g.names.length;
      const top = g.dir.split('/').slice(0, g.dir.startsWith('/') || g.dir.startsWith('.') ? 3 : 2).join('/');
      restTop.set(top, (restTop.get(top) || 0) + g.names.length);
      continue;
    }
    let line = `${g.dir} (${g.names.length}): ${g.names.slice(0, limit).join(', ')}`;
    shown += Math.min(g.names.length, limit);
    if (limit === 0) {
      line = `${g.dir} (${g.names.length}: ${extsOf(g.names)})`;
    } else if (g.names.length > limit) {
      line += `, … +${g.names.length - limit} more (${extsOf(g.names.slice(limit))})`;
    }
    out.push(line);
  }
  if (restPaths) {
    const by = [...restTop].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([d, c]) => `${d}/ ${c}`);
    out.push(`[… and ${plural(restPaths, 'more path')} in other folders — by top folder: ${by.join(', ')}${restTop.size > 12 ? ', …' : ''}]`);
  }
  const order = moved ? '; folders are in order of first appearance, not the original line order' : '';
  const what = limit === 0 ? `path list summarised by folder as "folder/ (file count: extensions)" — ${lines.length} paths, file names are not listed${order}` : shown < lines.length ? `path list grouped by folder as "folder/ (count): names", ${shown} of ${lines.length} names shown${order}` : `path list grouped by folder as "folder/ (count): names" (${lines.length} paths), nothing left out${order}`;
  return { kind: 'paths', lossy: shown < lines.length, what, body: out.join('\n') };
}

const LOGLINE = new RegExp(
  [
    '^\\s*\\[?\\d{4}-\\d\\d-\\d\\d[T ]\\d\\d:\\d\\d', // 2026-01-02 10:00 …
    '^\\s*\\[?\\d\\d:\\d\\d:\\d\\d', // 10:00:00 …
    '^\\s*\\[?[A-Z][a-z]{2} +\\d+ \\d\\d:\\d\\d:\\d\\d', // Jan  2 10:00:00 …
    '^\\s*[[(<]?(?:TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|FATAL|CRITICAL)\\b',
    '^\\s*(?:PASS|FAIL|ok|not ok|✓|✔|✗|✘|✖|×)\\s',
    '^\\s*test .* \\.\\.\\. \\w+$',
    '\\b(?:PASSED|FAILED|SKIPPED|XFAIL)\\b',
    '^\\s*(?:npm (?:warn|WARN|notice|error|ERR!|http)|Compiling|Downloading|Downloaded|Installing|Installed|Collecting|Building|Built|Finished|Running|Fetching|Unpacking|Preparing|Setting up|Requirement already|Step \\d+/\\d+)\\b',
    '^\\s*\\[\\s*\\d+\\s*[/%]',
  ].join('|'),
);
const FRAME = /^\s+at\s.+|^\s+File ".+", line \d+|^\s+\.\.\. \d+ more|^\s*\d+: +0x[0-9a-f]+ - |^\t.+\.go:\d+|^\s+from \S+:\d+:in /;
const PY_FRAME = /^\s+File ".+", line \d+/;

const NODE_FRAME = /^\s+at\s(?:.*\s)?\(?node:[\w/.-]+:\d+:\d+\)?$/;
const JVM_INTERNAL_FRAME =
  /^\s+at\s+(?:(?:[\w.$]+\/)?(?:java|javax|jakarta|sun|jdk|com\.sun)\.|org\.apache\.(?:catalina|coyote|tomcat|jasper|maven|logging)\.|org\.springframework\.|org\.hibernate\.|org\.eclipse\.jetty\.|io\.netty\.|org\.gradle\.|android\.(?:os|view|app|widget)\.|com\.android\.internal\.|androidx\.|kotlin\.coroutines\.|kotlinx\.coroutines\.)/;
const CAUSED_BY = /^\s*(?:Caused by|Suppressed):/;

const CODE_LINE =
  /[{};]\s*$|^\s*(?:\/\/|\/\*|\*\/|#!|#include\b|import\b|from\s+\S+\s+import\b|export\b|def\s+\w+\s*\(|class\s+\w+|function\b|const\b|let\b|var\b|return\b|if\s*\(|for\s*\(|while\s*\(|(?:if|for|while|with|async\s+(?:for|with))\s.*:\s*$|raise\s+\w+(?:\(|\s*$)|else\b|elif\b|try\b|catch\b|except\b|public\b|private\b|protected\b|static\b|fn\s+\w+|func\s+\w+|package\s+\w+|namespace\b|struct\b|enum\b|interface\b)|^\s*[\w.$[\]'"]+\s*[+*/-]?=\s*\S|^\s*[a-z_$][\w$]*(?:\.[\w$]+)+\(.*\)[;,]?\s*$/;
const SUMMARY =
  /\b\d+\s+(?:passed|failed|passing|failing|skipped|pending|errors?|warnings?|tests?|suites?|examples?|assertions?|problems?)\b|^\s*(?:Tests?|Test Suites|Suites|Summary|Totals?|Results?|Ran|Finished|Done|Completed|Build|Time|Duration|Elapsed|Exit|exit code)\b|^\s*ℹ\s|^=+ .+ =+$/i;

const GREP_NUM = /^(\d+)[:-]/;
// 3,4,5,9 → "3-5, 9"
function ranges(nums) {
  const out = [];
  for (let i = 0; i < nums.length; ) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    out.push(j > i ? `${nums[i]}-${nums[j]}` : String(nums[i]));
    i = j + 1;
  }
  return out.join(', ');
}

function crushLines(text, { viewer = false } = {}) {
  const lines = text.split('\n');
  const n = lines.length;
  if (n < 20) return null;
  const tpl = new Array(n).fill(null);
  const sev = new Uint8Array(n);
  const groups = new Map();
  let nonEmpty = 0;
  let logHits = 0;
  let codeHits = 0;
  let passHits = 0;
  let frameHits = 0;
  for (let i = 0; i < n; i++) {
    const l = lines[i];
    if (!l.trim()) continue;
    nonEmpty++;
    if (FRAME.test(l) || CAUSED_BY.test(l)) frameHits++;
    if (LOGLINE.test(l)) logHits++;
    else if (CODE_LINE.test(l)) codeHits++;
    if (PASS_LINE.test(l)) passHits++;
    sev[i] = CAUSED_BY.test(l) ? 2 : severityOf(l);
    const t = templateOf(l.length > 2000 ? l.slice(0, 2000) : l);
    if (lettersIn(t) < 8) continue;
    tpl[i] = t;
    let g = groups.get(t);
    if (!g) groups.set(t, (g = { idx: [], varies: false }));
    g.idx.push(i);
    if (!g.varies && l.replace(/\s+/g, ' ').trim() !== t) g.varies = true;
  }

  let numberedHits = 0;
  let rising = 0;
  let lastNo = -1;
  for (const l of lines) {
    const m = GREP_NUM.exec(l);
    if (!m) continue;
    numberedHits++;
    const no = Number(m[1]);
    if (no > lastNo) rising++;
    lastNo = no;
  }
  const numbered = nonEmpty >= 30 && numberedHits >= nonEmpty * 0.9 && rising >= numberedHits * 0.9 && logHits < nonEmpty * 0.2;

  let varying = 0;
  for (const g of groups.values()) if (g.varies && g.idx.length >= 3) varying += g.idx.length;

  const stackLike = nonEmpty >= 20 && frameHits >= nonEmpty * 0.5;
  const codeLike = !stackLike && codeHits >= nonEmpty * 0.5 && logHits < nonEmpty * 0.2;
  const logLike = nonEmpty >= 30 && !codeLike && (logHits >= nonEmpty * 0.5 || varying >= nonEmpty * 0.5);

  const testRun = !logLike && !codeLike && passHits >= 8 && logHits >= nonEmpty * 0.1;

  if (!stackLike && n < 30) return null;
  if ((viewer || tiny) && !stackLike && (nonEmpty < 30 || logHits < nonEmpty * 0.5)) return null;
  if (viewer && stackLike) return null;
  const state = new Uint8Array(n);
  const notes = new Map();
  const stood = new Map();
  const stand = (at, drop) => stood.set(at, stood.has(at) ? [...stood.get(at), ...drop] : [...drop]);
  const held = new Set();
  let merged = 0;

  const isFrame = (i) => FRAME.test(lines[i]) || (i > 0 && PY_FRAME.test(lines[i - 1]) && /^\s{2,}\S/.test(lines[i]));
  for (let i = 0; i < n; ) {
    if (!isFrame(i)) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && isFrame(j)) j++;

    let inner = 0;
    const collapseInternals = (re, label) => {
      for (let a = i; a < j; ) {
        if (state[a]) {
          a++;
          continue;
        }
        let b = a;
        while (b < j && !state[b] && re.test(lines[b])) b++;
        if (b - a >= 3 && a > 0) {
          const drop = Array.from({ length: b - a }, (_, k) => a + k);
          for (const k of drop) state[k] = 1;
          stand(a - 1, drop);
          const note = `[… ${b - a} more stack frames inside ${label}]`;
          notes.set(a - 1, notes.has(a - 1) ? `${notes.get(a - 1)}\n${note}` : note);
          merged += b - a;
          inner += b - a;
        }
        a = Math.max(b, a + 1);
      }
    };
    collapseInternals(NODE_FRAME, 'Node internals');
    collapseInternals(JVM_INTERNAL_FRAME, 'JVM/framework internals');
    const left = [];
    for (let k = i; k < j; k++) if (!state[k]) left.push(k);
    if (left.length >= 14) {
      const drop = left.slice(6, -4);
      for (const k of drop) state[k] = 1;
      stand(left[5], drop);
      const note = `[… ${drop.length} more stack frames]`;
      notes.set(left[5], notes.has(left[5]) ? `${notes.get(left[5])}\n${note}` : note);
      merged += drop.length;
    }
    if (inner || left.length >= 14) for (let k = i; k < j; k++) held.add(k);
    i = j;
  }

  const rises = (idx) => {
    const rows = idx.map((i) => (lines[i].length > 400 ? lines[i].slice(0, 400) : lines[i]).match(/\d+(?:\.\d+)?/g) || []);
    const k = rows[0].length;
    if (!k || rows.some((r) => r.length !== k)) return false;
    for (let p = 0; p < k; p++) {
      let up = false;
      let ok = true;
      for (let j = 1; j < rows.length && ok; j++) {
        const a = Number(rows[j - 1][p]);
        const b = Number(rows[j][p]);
        if (b < a) ok = false;
        else if (b > a) up = true;
      }
      if (ok && up) return true;
    }
    return false;
  };

  const mergeGroup = (all, keepFirst, noteOf = null, keepLast = 1) => {
    const idx = all.filter((i) => !state[i] && !held.has(i));
    if (idx.length <= keepFirst) return;
    const last = keepLast < 0 ? (rises(idx) ? 1 : 0) : keepLast;

    const drop = idx.slice(keepFirst, idx.length - last).filter((i) => !notes.has(i));
    const note = noteOf
      ? noteOf(drop.length)
      : `[… ${drop.length} more lines, only numbers/ids differ${numbered ? `, at lines ${ranges(drop.map((i) => Number(GREP_NUM.exec(lines[i])?.[1])).filter(Number.isFinite))}` : ''}]`;
    const gain = drop.reduce((s, i) => s + lines[i].length + 1, 0) - note.length - 1;
    if (drop.length < 2 || gain <= 0) return;
    for (const i of drop) state[i] = 1;
    const at = idx[keepFirst - 1];
    notes.set(at, notes.has(at) ? `${notes.get(at)}\n${note}` : note);
    stand(at, drop);
    merged += drop.length;
  };
  if (logLike || testRun) {

    if (logHits >= nonEmpty * 0.5 || testRun) {
      const PASS = '\u0000pass';
      const forms = new Map();
      for (let i = 0; i < n; i++) {
        if (state[i] || held.has(i) || sev[i] || !lines[i].trim()) continue;
        let key = PASS;
        if (!PASS_LINE.test(lines[i])) {
          if (tpl[i] === null) continue;
          key = formOf(tpl[i]);
          if (lettersIn(key) < 3) continue;
        }
        const g = forms.get(key);
        if (g) g.push(i);
        else forms.set(key, [i]);
      }
      for (const [key, idx] of forms) {

        if (idx.length < 8 || idx.every((i) => tpl[i] === tpl[idx[0]])) continue;
        if (key === PASS) mergeGroup(idx, 1, (k) => `[… ${k} more passing lines]`, 0);
        else if (!tiny && !testRun) mergeGroup(idx, 2, (k) => `[… ${k} more lines, only names/numbers differ]`);
      }
    }
  }
  if ((logLike || testRun) && !tiny && passHits >= 8) {

    const lastAt = new Map();
    for (let i = 0; i < n; i++) if (!state[i] && FAIL_LINE.test(lines[i])) lastAt.set(lines[i].trim(), i);
    const indent = (l) => l.length - l.trimStart().length;

    const alone = (k) => {
      const next = lines[k + 1] ?? '';
      return !next.trim() || indent(next) <= indent(lines[k]) || PASS_LINE.test(next) || FAIL_LINE.test(next);
    };
    const again = (k) => !state[k] && !held.has(k) && !notes.has(k) && FAIL_LINE.test(lines[k]) && lastAt.get(lines[k].trim()) > k && alone(k);
    for (let i = 0; i < n; ) {
      if (!again(i)) {
        i++;
        continue;
      }
      const drop = [];
      let j = i;

      for (; j < n && (state[j] || again(j)); j++) if (!state[j]) drop.push(j);
      let at = i - 1;
      while (at >= 0 && state[at]) at--;
      const note = `[… ${plural(drop.length, 'failing-test line')} left out here: repeated below with the details]`;
      const gain = drop.reduce((sum, k) => sum + lines[k].length + 1, 0) - note.length - 1;
      if (at >= 0 && gain > 0) {
        for (const k of drop) state[k] = 1;
        notes.set(at, notes.has(at) ? `${notes.get(at)}\n${note}` : note);
        stand(at, drop);
        merged += drop.length;
      }
      i = j;
    }

    let diffAt = -1;
    for (let i = 0; i < n; i++) {
      if (/^\s*\+ actual - expected\b/.test(lines[i])) diffAt = i;
      if (diffAt < 0 || !/^\s+generatedMessage: true,$/.test(lines[i])) continue;
      diffAt = -1;
      const pad = /^\s+/.exec(lines[i])[0];
      const drop = [];
      for (let j = i + 1; j < n && lines[j].startsWith(pad) && /^\w+: /.test(lines[j].slice(pad.length)); j++) {
        if (/^(?:actual|expected): .*,$/.test(lines[j].slice(pad.length)) && lines[j].length <= 500 && !state[j] && !notes.has(j)) drop.push(j);
      }
      if (!drop.length) continue;
      const at = drop[0] - 1;
      const names = drop.map((k) => /^\w+/.exec(lines[k].slice(pad.length))[0]).join(' / ');
      const note = `${pad}[… ${names} left out: the same ${drop.length > 1 ? 'values' : 'value'} as in the comparison above]`;
      const gain = drop.reduce((sum, k) => sum + Math.min(lines[k].length, LOG_CLIP + 40) + 1, 0) - note.length - 1;
      if (state[at] || gain <= 0) continue;
      for (const k of drop) state[k] = 1;
      notes.set(at, notes.has(at) ? `${notes.get(at)}\n${note}` : note);
      stand(at, drop);
      merged += drop.length;
    }
  }
  if (logLike) {

    const errGroups = [];
    for (const g of groups.values()) {
      if (g.idx.length < 3) continue;
      if (sev[g.idx[0]] === 2) errGroups.push(g);
      else mergeGroup(g.idx, 1, null, -1);
    }

    let live = 0;
    for (let i = 0; i < n; i++) if (!state[i]) live++;
    const spare = errGroups.reduce((s, g) => s + Math.max(0, g.idx.filter((i) => !state[i] && !held.has(i)).length - 8), 0);
    const tight = !tiny && !numbered && live - spare > LINE_CAP;
    for (const g of errGroups) mergeGroup(g.idx, tight ? 3 : 7);
  } else {

    for (let i = 0; i < n; ) {
      let j = i + 1;
      if (tpl[i] !== null) while (j < n && tpl[j] === tpl[i]) j++;
      if (j - i >= 6) mergeGroup(Array.from({ length: j - i }, (_, k) => i + k), 3);
      i = j;
    }
  }

  let capped = 0;
  const kept = [];
  for (let i = 0; i < n; i++) if (!state[i]) kept.push(i);
  const lineMax = (i) => (sev[i] === 2 || tiny ? 600 : LOG_CLIP);
  if (!tiny && logLike && !numbered && kept.length > LINE_CAP) {

    const want = new Set();
    let used = 0;
    const cost = (i) => Math.min(lines[i].length, lineMax(i) + 40) + 1 + (notes.has(i) ? notes.get(i).length + 1 : 0);
    const take = (i) => {
      if (want.has(i)) return;
      want.add(i);
      used += cost(i);
    };
    const room = (i) => want.size < LINE_CAP && used + cost(i) <= LOG_CHARS;
    const edge = (list, most, least, chars) => {
      let sum = 0;
      for (let k = 0; k < Math.min(most, list.length); k++) {
        sum += cost(list[k]);
        if (k >= least && sum > chars) break;
        take(list[k]);
      }
    };
    edge(kept, 15, 5, LOG_CHARS * 0.15);
    edge([...kept].reverse(), 25, 8, LOG_CHARS * 0.25);
    for (const i of kept.filter((x) => SUMMARY.test(lines[x])).slice(-12)) take(i);
    const pos = new Map(kept.map((i, k) => [i, k]));
    const errs = kept.filter((i) => sev[i] === 2);
    const picked = [...errs.slice(0, 30), ...errs.slice(30).slice(-8)];
    for (const i of picked) if (want.size < LINE_CAP) take(i);
    const warns = kept.filter((i) => sev[i] === 1);
    for (const i of [...warns.slice(0, 8), ...warns.slice(8).slice(-2)]) if (room(i)) take(i);
    for (const d of [1, -1, 2, -2, 3, 4, 5])
      for (const i of picked) {
        const j = kept[pos.get(i) + d];
        if (j !== undefined && !want.has(j) && room(j)) take(j);
      }
    for (const i of kept) {
      if (want.has(i)) continue;
      state[i] = 2;
      capped++;

      if (!stood.has(i)) continue;
      for (const j of stood.get(i)) state[j] = 2;
      merged -= stood.get(i).length;
      capped += stood.get(i).length;
      notes.delete(i);
    }
  }
  if (!merged && !capped) return null;
  const out = [];
  let gap = 0;
  let lastBlank = false;
  let cutSince = false;
  for (let i = 0; i < n; i++) {
    if (state[i] === 2) gap++;
    if (state[i]) {
      cutSince = true;
      continue;
    }
    const blank = !lines[i].trim();

    if (blank && lastBlank && cutSince) continue;
    if (gap) out.push(`[… ${plural(gap, 'line')} omitted]`);
    gap = 0;
    out.push(logLike || testRun ? clip(lines[i], lineMax(i)) : lines[i]);
    lastBlank = blank;
    cutSince = false;
    if (notes.has(i)) out.push(notes.get(i));
  }
  if (gap) out.push(`[… ${plural(gap, 'line')} omitted]`);

  const what = capped ? 'similar lines merged, then cut to the errors, warnings, summary, start and end' : '';
  return { kind: (logLike || testRun || stackLike) && !numbered ? 'log' : 'repeats', lossy: true, what, body: out.join('\n') };
}

const REPEAT_MIN = 80;
function crushRepeated(text) {
  const lines = text.split('\n');
  const count = new Map();
  for (const l of lines) if (l.length >= REPEAT_MIN) count.set(l, (count.get(l) || 0) + 1);
  let dup = 0;
  for (const [l, c] of count) dup += (c - 1) * (l.length + 1);
  if (dup < text.length * 0.5) return null;
  const seen = new Set();
  const out = [];
  let lastBlank = false;
  let cutSince = false;
  for (const l of lines) {
    const c = count.get(l) || 1;
    if (c > 1 && seen.has(l)) {
      cutSince = true;
      continue;
    }
    const blank = !l.trim();
    if (blank && lastBlank && cutSince) continue;
    out.push(l);
    lastBlank = blank;
    cutSince = false;
    if (c > 1) {
      seen.add(l);
      out.push(`[… the line above appears ${c} times]`);
    }
  }
  return { kind: 'repeats', lossy: true, what: 'lines repeated word for word shown once, where they first appear, with their count', body: out.join('\n') };
}

export const LONG_LINE = 2000;
const WRAP_AT = 1500;

export function wrapLong(text) {
  const src = text.split('\n');
  if (!src.some((l) => l.length > LONG_LINE)) return text;
  const lo = WRAP_AT * 0.4;
  const out = [];
  for (const line of src) {
    let rest = line;
    while (rest.length > LONG_LINE) {
      const win = rest.slice(0, WRAP_AT);
      let at = -1;
      for (const m of win.matchAll(/[.!?。…]["')\]]*\s+/g)) if (m.index + m[0].length >= lo) at = m.index + m[0].length;
      if (at < 0) {
        const tag = win.lastIndexOf('><');
        if (tag >= lo) at = tag + 1;
      }
      if (at < 0) {
        const sp = Math.max(win.lastIndexOf(' '), win.lastIndexOf('\t'));
        if (sp >= lo) at = sp + 1;
      }
      if (at < 0) {
        at = WRAP_AT;
        const c = rest.charCodeAt(at - 1);
        if (c >= 0xd800 && c <= 0xdbff) at--;
      }
      out.push(rest.slice(0, at));
      rest = rest.slice(at);
    }
    out.push(rest);
  }
  return out.join('\n');
}

const PROSE_MIN = 30_000;
const PROSE_MID = 8_000;
const H_ATX = /^(#{1,6})\s+\S/;

const STR_LINE = /^\s*(?:[\w$]+\s*[:=]\s*)?(['"]).*(?:\\n\1|\1\s*[,+])\s*$|^\s*[\w.$-]+[:=]?\s*(['"]).*\2\s*[,;+)]*\s*$/;

const KV_LINE = /^\s*["']?[\w.$-]+["']?\s*:\s+\S/;

const SENT = /[.,;:!?](?:\s|$)|[。，、；：！？]/;

const SRC_MARK = /^\/\*|\*\/$|"""|'''|^=(?:cut|pod|head[1-4]|over|back|item)\b/;
const SENT_END = /[.!?。]["')\]]*(?=\s|$)/g;
const PART_MAX = 2000;

const LINK_URL = / \((?=[^()\s]*(?:[/:#]|\.[a-z]{2,5}(?=[?#)])))[^()\s]{1,200}\)/gi;

function leadOf(s, max) {
  const t = s.trim().replace(/\s+/g, ' ');
  if (t.length <= max) return t;
  let end = -1;
  for (const m of t.matchAll(SENT_END)) {
    const e = m.index + m[0].length;
    if (e > max) break;
    if (e >= 30) {
      end = e;
      break;
    }
  }
  return end > 0 ? t.slice(0, end) : `${t.slice(0, max).replace(/\s+\S*$/, '')}…`;
}

function crushProse(text, { page = false } = {}) {
  if (text.length < PROSE_MID) return null;
  const mid = text.length < PROSE_MIN;
  const lines = wrapLong(text).split('\n');
  const n = lines.length;

  const fenced = new Uint8Array(n);

  const atx = new Uint8Array(n);
  const tplCount = new Map();
  let fence = false;
  let total = 0;
  let wordy = 0;
  let words = 0;
  let code = 0;
  let block = 0;
  let logs = 0;
  let nonEmpty = 0;
  let mdHeads = 0;
  let marks = 0;
  let said = 0;
  let saidP = 0;
  let item = 0;
  let itemP = 0;
  const firsts = new Map();
  for (let i = 0; i < n; i++) {
    const l = lines[i];
    const t = l.trim();
    if (/^(?:```|~~~)/.test(t)) {
      fence = !fence;
      fenced[i] = 1;
      continue;
    }
    if (!t) continue;
    if (fence) {
      fenced[i] = 1;
      block += t.length;
      continue;
    }
    nonEmpty++;
    if (SRC_MARK.test(t)) marks++;
    if (t.length <= 120 && H_ATX.test(t) && !/^(?: {4}|\t)/.test(l) && (i === 0 || atx[i - 1] || !lines[i - 1].trim())) {
      atx[i] = 1;
      mdHeads++;
      continue;
    }
    total += t.length;
    if (LOGLINE.test(l)) logs++;
    const bullet = /^(?:[-*+•]|\d+[.)])\s+\S/.test(t);
    const head = t.slice(0, 40).split(/\s+/)[bullet ? 1 : 0].toLowerCase();
    firsts.set(head, (firsts.get(head) || 0) + 1);
    if (CODE_LINE.test(l) || STR_LINE.test(l) || KV_LINE.test(l)) code += t.length;
    else if (t.split(/\s+/).length >= 5 && lettersIn(t) >= t.length * 0.6) {
      wordy += t.length;
      words += t.split(/\s+/).length;
      const p = SENT.test(t) ? 1 : 0;
      if (bullet) item++, (itemP += p);
      else said++, (saidP += p);
    }
    const tp = templateOf(t.length > 300 ? t.slice(0, 300) : t);
    if (lettersIn(tp) >= 3) tplCount.set(tp, (tplCount.get(tp) || 0) + 1);
  }
  let repeated = 0;
  for (const c of tplCount.values()) if (c >= 3) repeated += c;

  if (nonEmpty < (mid ? 8 : 20)) return null;
  const strict = !page || mid;
  if (strict && (logs >= nonEmpty * 0.1 || repeated >= nonEmpty * 0.15 || (marks >= 6 && marks >= nonEmpty * 0.01))) return null;

  if (strict && (mdHeads >= 3 ? block > (total + block) * 0.5 || wordy < total * 0.6 || code > total * 0.25 : wordy < (total + block) * 0.6 || code + block > (total + block) * 0.25)) return null;

  const md = mdHeads >= 3;
  const need = md ? said : said + item;
  if (strict && need >= (mid ? 3 : 10) && (md ? saidP : saidP + itemP) < need * 0.55) return null;

  if (mid && (!words || wordy / words > 10)) return null;
  if (strict && !md && (!mid || nonEmpty >= 40)) {
    const top = [...firsts.values()].sort((a, b) => b - a).slice(0, 5).reduce((a, b) => a + b, 0);
    if (top >= nonEmpty * 0.7) return null;
  }

  const bare = page ? (l) => l.replace(LINK_URL, '') : (l) => l;

  const heads = [];
  for (let i = 0; i < n; i++) {
    if (fenced[i]) continue;
    const t = lines[i].trim();
    if (!t || t.length > 120) continue;
    const m = atx[i] ? H_ATX.exec(t) : null;
    if (m) {
      heads.push({ at: i, level: m[1].length, title: bare(t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')) });
      continue;
    }
    const prevBlank = i === 0 || !lines[i - 1].trim();
    if (!prevBlank || !/\p{L}/u.test(t)) continue;
    const next = (lines[i + 1] ?? '').trim();
    if (/^(?:={3,}|-{3,})$/.test(next)) heads.push({ at: i, level: next[0] === '=' ? 1 : 2, title: t });
    else if (t.length <= 80 && !/[.,;:!?]$/.test(t)) {
      const num = /^(\d+(?:\.\d+)*)\.?\s+\p{Lu}/u.exec(t);
      if (num && !next && t.split(/\s+/).length <= 10) heads.push({ at: i, level: Math.min(6, num[1].split('.').length + 1), title: t });
      else if (lines[i] === t && lettersIn(t) >= 3 && /^[\p{Lu}\d][\p{Lu}\d &/()-]*$/u.test(t)) heads.push({ at: i, level: 2, title: t });
    }
  }
  if (mid) return condenseProse(lines, heads);
  const budget = budgetFor(text.length);

  const readable = (i) => !fenced[i] && lettersIn(lines[i].replace(/<!--.*?-->|!?\[!?\[[^\]]*\]\([^)]*\)\]\([^)]*\)|!\[[^\]]*\]\([^)]*\)|<[^>]+>/g, '')) >= 3;
  const firstText = (from, to) => {
    for (let i = from; i <= to; i++) if (readable(i)) return bare(lines[i]);
    return '';
  };
  const out = [];
  let what;
  if (heads.length >= 3) {

    const MAX = 80;
    let top = Math.max(...heads.map((h) => h.level));
    while (top > 1 && heads.filter((h) => h.level <= top).length > MAX && heads.filter((h) => h.level < top).length >= 3) top--;
    const shown = heads.filter((h) => h.level <= top);
    const isHead = new Set(heads.map((h) => h.at));
    const lead1 = (from, to) => {
      for (let i = from; i <= to; i++) if (!isHead.has(i) && readable(i)) return bare(lines[i]);
      return '';
    };
    const entries = shown.map((h, k) => {
      const end = (shown[k + 1]?.at ?? n) - 1;
      const subs = heads.filter((x) => x.at > h.at && x.at <= end).length;
      return { h, end, subs };
    });
    let keep = entries;
    let gapAt = -1;
    if (entries.length > MAX) {
      keep = [...entries.slice(0, 60), ...entries.slice(-20)];
      gapAt = 60;
    }
    const headCost = keep.reduce((s, e) => s + Math.min(e.h.title.length, 100) + 24, 0);
    const intro = heads[0].at > 0 ? leadOf(lead1(0, heads[0].at - 1), Math.min(500, Math.round(budget * 0.15))) : '';
    const room = Math.floor((budget - headCost - intro.length) / keep.length) - 3;
    const lead = room >= 50 ? Math.min(room, 220) : 0;
    for (const e of keep) {
      e.head = `${clip(e.h.title, 100)}  [lines ${e.h.at + 1}-${e.end + 1}${e.subs ? `; +${plural(e.subs, 'subsection')}` : ''}]`;
      e.lead = lead ? leadOf(lead1(e.h.at + 1, e.end), lead) : '';
    }

    const cum = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + lines[i].length + 1;
    const sizeOf = (e) => cum[e.end + 1] - cum[e.h.at + 1];
    const spare = budget - intro.length - keep.reduce((t, e) => t + e.head.length + e.lead.length + 4, 0);
    const big = keep.filter((e) => sizeOf(e) >= 6000);
    const bigTotal = big.reduce((t, e) => t + sizeOf(e), 0);
    let marks = 0;
    if (spare >= 300)
      for (const e of big) {
        const want = Math.min(12, Math.floor(sizeOf(e) / 2500), Math.floor((spare * sizeOf(e)) / bigTotal / 110));
        if (want < 1) continue;
        let cands = [];
        for (let i = e.h.at + 1; i <= e.end; i++) if (isHead.has(i)) cands.push(i);
        if (cands.length < 2) {
          cands = [];
          for (let i = e.h.at + 2; i <= e.end; i++) if (!isHead.has(i) && readable(i) && !lines[i - 1].trim()) cands.push(i);
        }
        e.marks = [];
        let c = 0;
        for (let j = 1; j <= want && c < cands.length; j++) {
          const target = cum[e.h.at + 1] + (sizeOf(e) * j) / (want + 1);
          while (c < cands.length - 1 && cum[cands[c]] < target) c++;
          const i = cands[c++];

          const more = lines[i].trim().length < 40 && i < e.end && lines[i + 1].trim() && !isHead.has(i + 1) ? ` ${lines[i + 1]}` : '';
          e.marks.push(`    line ${i + 1}: ${leadOf(bare(lines[i] + more), 90)}`);
        }
        marks += e.marks.length;
      }
    if (intro) out.push(`(start, lines 1-${heads[0].at}) ${intro}`);
    keep.forEach((e, k) => {
      if (k === gapAt) out.push(`[… ${plural(entries.length - keep.length, 'section')} omitted]`);
      out.push(e.head);
      if (e.lead) out.push(`  ${e.lead}`);
      if (e.marks) out.push(...e.marks);
    });
    const extras = [lead ? 'the opening words of each section' : '', marks ? 'a few line markers inside the long sections' : ''].filter(Boolean);
    what = `long document (${plural(n, 'line')}) shown as an outline only: ${plural(keep.length, 'heading')} with their line ranges in the saved file${extras.length > 1 ? `, ${extras.join(' and ')}` : extras.length ? ` and ${extras[0]}` : ''} — the text of the sections is not included`;
  } else {

    const paras = [];
    for (let i = 0; i < n; ) {
      if (!lines[i].trim()) {
        i++;
        continue;
      }
      let j = i;
      let size = 0;
      while (j < n && lines[j].trim() && size < PART_MAX) size += lines[j++].length + 1;
      paras.push({ from: i, to: j - 1, size });
      i = j;
    }
    const parts = Math.min(40, Math.max(8, Math.round(budget / 150)), paras.length);
    const per = paras.reduce((s, p) => s + p.size, 0) / parts;
    const chunks = [];
    let cur = null;
    for (const p of paras) {
      if (!cur) cur = { from: p.from, to: p.to, size: 0 };
      cur.to = p.to;
      cur.size += p.size;
      if (cur.size >= per && chunks.length < parts - 1) {
        chunks.push(cur);
        cur = null;
      }
    }
    if (cur) chunks.push(cur);
    if (chunks.length < 3) return null;
    const lead = Math.max(60, Math.min(240, Math.floor(budget / chunks.length) - 20));
    for (const c of chunks) out.push(`[lines ${c.from + 1}-${c.to + 1}] ${leadOf(firstText(c.from, c.to), lead)}`);
    what = `long text (${plural(n, 'line')}) shown as an outline only: the opening sentence of each of ${chunks.length} parts with its line range in the saved file — the rest of the text is not included`;
  }
  return { kind: 'prose', lossy: true, what, body: out.join('\n') };
}

const PARA_KEEP = 280;
const ITEM_KEEP = 200;
const BLOCK_KEEP = 12;
const BLOCK_SHOW = 7;
const BULLET = /^\s*(?:[-*+•]|\d+[.)])\s+\S/;

function leadsOf(s, max) {
  const t = s.trim().replace(/\s+/g, ' ');
  if (t.length <= max) return t;
  let end = -1;
  for (const m of t.matchAll(SENT_END)) {
    const e = m.index + m[0].length;
    if (e > max) break;
    if (e >= 30) end = e;
  }
  return end > 0 ? t.slice(0, end) : `${t.slice(0, max).replace(/\s+\S*$/, '')}…`;
}

function condenseProse(lines, heads) {
  const n = lines.length;
  const isHead = new Set(heads.map((h) => h.at));
  const isFence = (i) => /^\s*(?:```|~~~)/.test(lines[i]);
  const out = [];
  const gap = () => out.length && out[out.length - 1] !== '' && out.push('');
  const sizeOf = (arr) => arr.reduce((s, l) => s + l.length + 1, 0);
  let paras = 0;
  let cut = 0;
  let blocks = 0;
  const block = (from, to, noun) => {
    if (to - from + 1 <= BLOCK_KEEP) {
      for (let k = from; k <= to; k++) out.push(lines[k]);
      return;
    }
    for (let k = from; k < from + BLOCK_SHOW; k++) out.push(lines[k]);
    out.push(`[… ${to - from + 1 - BLOCK_SHOW} more ${noun}, from line ${from + BLOCK_SHOW + 1}]`);
    blocks++;
  };

  const lead = (from, to, min) => {
    const part = lines.slice(from, to);
    const joined = part.map((l) => l.trim()).join(' ');
    const columns = part.filter((l) => /\S {2,}\S/.test(l)).length >= part.length * 0.5;
    const text = !columns && lettersIn(joined) >= joined.length * 0.6 && SENT.test(joined) ? leadsOf(joined, Math.min(600, Math.max(min, Math.round(joined.length * 0.4)))) : joined;
    if (joined.length - text.length < 80) {
      out.push(...part);
      return;
    }
    out.push(`${/^\s*/.exec(part[0])[0]}${text} [… line ${from + 1}]`);
    cut++;
  };
  for (let i = 0; i < n; ) {
    if (!lines[i].trim()) {
      i++;
      continue;
    }
    if (isFence(i)) {
      const mark = lines[i].trim().slice(0, 3);
      let j = i + 1;
      while (j < n && !lines[j].trim().startsWith(mark)) j++;
      gap();
      out.push(lines[i]);
      block(i + 1, Math.min(j, n) - 1, 'lines of this code block');
      if (j < n) out.push(lines[j]);
      i = j + 1;
      continue;
    }
    if (isHead.has(i)) {
      gap();
      out.push(lines[i]);
      if (i + 1 < n && /^\s*(?:={3,}|-{3,})\s*$/.test(lines[i + 1])) out.push(lines[++i]);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < n && lines[j].trim() && !isHead.has(j) && !isFence(j)) j++;
    const para = lines.slice(i, j);
    gap();
    paras++;
    if (sizeOf(para) <= PARA_KEEP) out.push(...para);
    else if (para.every((l) => /^(?: {4}|\t)/.test(l))) block(i, j - 1, 'lines of this indented block');
    else if (para.filter((l) => l.trimStart().startsWith('|')).length >= para.length * 0.6) block(i, j - 1, 'table rows');
    else if (para.some((l) => BULLET.test(l))) {

      for (let a = i; a < j; ) {
        let b = a + 1;
        while (b < j && !BULLET.test(lines[b])) b++;
        if (sizeOf(lines.slice(a, b)) <= ITEM_KEEP) out.push(...lines.slice(a, b));
        else lead(a, b, 140);
        a = b;
      }
    } else lead(i, j, 160);
    i = j;
  }
  if (paras < 5 || cut + blocks === 0) return null;
  const what = `text condensed (${plural(n, 'line')} in the saved file): every heading, short paragraph and short code block is kept; ${plural(cut, 'long paragraph or list item', 'long paragraphs or list items')} cut after the opening sentences${blocks ? `, ${plural(blocks, 'long code block or table', 'long code blocks or tables')} after the first ${BLOCK_SHOW} lines` : ''} — each cut is marked "[… line N]" with its line in the saved file`;
  return { kind: 'prose', lossy: true, what, body: out.join('\n') };
}

const TABLE_ROWS = 12;
const HEAD_CELL = /^[\p{L}_#][\p{L}\d _.\-/()%#:]{0,59}$/u;
const NUM_CELL = /^-?\d+(?:\.\d+)?$/;
const RULE_LINE = /^[\s|+:=-]*-[\s|+:=-]*$/;

export function splitCsv(line, d) {
  if (!line.includes('"')) return line.split(d);
  const cells = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c !== '"') cur += c;
      else if (line[i + 1] === '"') {
        cur += '"';
        i++;
      } else q = false;
    } else if (c === '"' && cur === '') q = true;
    else if (c === d) {
      cells.push(cur);
      cur = '';
    } else cur += c;
  }
  if (q) return null;
  cells.push(cur);
  return cells;
}

const SQL_FOOTER = /^\(\d+\s+rows?\)$|^\d+\s+rows?\s+(?:selected|in set|returned)\b/i;

function readTable(text) {
  const lines = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (lines.length < TABLE_ROWS + 1) return null;

  let h = -1;
  let hasRule = false;
  for (let i = 0; i < Math.min(lines.length - 1, 8); i++) {
    if (lines[i].includes('|') && !RULE_LINE.test(lines[i]) && RULE_LINE.test(lines[i + 1]) && (/[|+]/.test(lines[i + 1]) || lines[i + 1].trim().length >= 8)) {
      h = i;
      hasRule = true;
      break;
    }
  }
  // Borderless pipe-separated SQL output (e.g. `COL1 | COL2 | COL3` followed directly by data rows)
  if (h < 0) {
    for (let i = 0; i < Math.min(lines.length - TABLE_ROWS, 4); i++) {
      if (!lines[i].includes('|') || RULE_LINE.test(lines[i])) continue;
      const edged = /^\s*\|/.test(lines[i]);
      const parseCells = (l) => (edged ? l.trim().replace(/^\|/, '').replace(/\|$/, '') : l).split(/(?<!\\)\|/).map((c) => c.trim());
      const head = parseCells(lines[i]);
      if (head.length < 2 || head.some((x) => !x || !HEAD_CELL.test(x) || x.split(/\s+/).length > 5) || new Set(head).size !== head.length) continue;
      let okRows = 0;
      for (let k = i + 1; k < Math.min(lines.length, i + 1 + TABLE_ROWS); k++) {
        if (lines[k].includes('|') && !RULE_LINE.test(lines[k]) && parseCells(lines[k]).length === head.length) okRows++;
        else break;
      }
      if (okRows >= TABLE_ROWS) {
        h = i;
        hasRule = false;
        break;
      }
    }
  }
  if (h >= 0) {
    const lead = lines.slice(0, h).filter((l) => l.trim() && !RULE_LINE.test(l));
    const edged = /^\s*\|/.test(lines[h]);
    const cells = (l) => (edged ? l.trim().replace(/^\|/, '').replace(/\|$/, '') : l).split(/(?<!\\)\|/).map((c) => c.trim());
    const head = cells(lines[h]);
    const rows = [];
    let i = h + (hasRule ? 2 : 1);
    for (; i < lines.length; i++) {
      const l = lines[i];
      if (!l.trim()) break;
      if (RULE_LINE.test(l)) {
        i++;
        break;
      }
      if (SQL_FOOTER.test(l.trim())) break;
      const c = cells(l);
      if (c.length !== head.length) break;
      rows.push(c);
    }
    const tail = lines.slice(i).filter((l) => l.trim());
    if (head.length < 2 || head.some((x) => !x) || new Set(head).size !== head.length) return null;
    if (rows.length < TABLE_ROWS || lead.length > 3 || tail.length > 4) return null;
    return { kind: 'pipe', d: ' | ', head, headRaw: head.join(' | '), rows, raw: rows.map((r) => r.join(' | ')), lead, tail, first: h + (hasRule ? 3 : 2) };
  }

  for (const d of ['\t', ',', ';']) {
    const first = splitCsv(lines[0], d);
    if (!first || first.length < (d === '\t' ? 2 : 3)) continue;
    const head = first.map((x) => x.trim());

    if (head.some((x) => !HEAD_CELL.test(x) || /[.:]$/.test(x) || x.split(/\s+/).length > 5) || new Set(head).size !== head.length) continue;
    const rows = [];
    const raw = [];
    let i = 1;
    for (; i < lines.length; i++) {
      if (!lines[i].trim()) break;
      const c = splitCsv(lines[i], d);
      if (!c || c.length !== head.length) break;
      rows.push(c);
      raw.push(lines[i]);
    }
    const tail = lines.slice(i).filter((l) => l.trim());
    if (rows.length < TABLE_ROWS || tail.length > 3) continue;

    const tplHead = templateOf(lines[0]);
    if (raw.filter((l) => templateOf(l) === tplHead).length >= rows.length * 0.3) continue;
    return { kind: 'delim', d, head, headRaw: lines[0], rows, raw, lead: [], tail, first: 2 };
  }
  return null;
}

function crushTable(text) {
  const t = readTable(text);
  if (!t) return null;
  const { head, rows, raw, d } = t;
  const n = rows.length;
  const pipe = t.kind === 'pipe';
  const numeric = head.map((_, c) => rows.every((r) => NUM_CELL.test(r[c])));
  const objs = rows.map((r) => Object.fromEntries(head.map((k, c) => [k, numeric[c] ? Number(r[c]) : r[c]])));

  const sel = select(raw, raw, { noun: 'rows', minLetters: 12, extra: n >= 20 ? unusualRows(objs, head) : [] });
  if (sel.shown === n) {

    if (!pipe) return null;
    return { kind: 'table', lossy: false, what: `table (${plural(n, 'row')}) rewritten without borders and column padding, cells separated by " | ", nothing left out`, body: [...t.lead, t.headRaw, ...raw, ...t.tail].join('\n') };
  }
  const lines = [...t.lead, `#${d}${t.headRaw}`, ...renderUnits(n, sel, (i) => `${i + 1}${d}${clip(raw[i], UNIT_CLIP)}`, 'row')];
  const sums = head
    .slice(0, 16)
    .map((k) => columnSummary(objs, k))
    .filter(Boolean);
  if (sums.length) lines.push(`columns over all ${n} rows — ${sums.join('; ')}`);
  lines.push(...t.tail);
  const label = pipe ? 'table' : d === '\t' ? 'tab-separated table' : d === ',' ? 'CSV table' : 'semicolon-separated table';

  const at = text.split('\n').some((l) => l.length > LONG_LINE) ? '1 = first data row' : `row N is line N+${t.first - 1} of the saved file`;
  const what = `${label} cut to its first, last, unusual and error rows: ${sel.shown} of ${plural(n, 'row')} shown${pipe ? ', borders and column padding removed' : ''}; the added first column "#" is the row number (${at})`;
  return { kind: 'table', lossy: true, what, body: lines.join('\n') };
}

const CFG_NOTE = /^\s*[#;]/;
const CFG_KV = /^\s*(?:export\s+)?["']?[\w.@/$-]+["']?\s*(?::(?:\s|$)|=)/;
const CFG_SECT = /^\s*\[{1,2}[^\][\n]+\]{1,2}\s*(?:[#;].*)?$/;
const CFG_ITEM = /^\s*-(?:\s|$)/;
const CFG_BLOCK = /(?::|^\s*-)\s*[|>][+-]?\d*\s*(?:#.*)?$/;

function crushConfig(text) {
  const lines = text.split('\n');
  const n = lines.length;
  if (n < 30 || lines[0].startsWith('#!')) return null;
  const keep = new Uint8Array(n);
  let comments = 0;
  let blanks = 0;
  let kv = 0;
  let items = 0;
  let other = 0;
  let block = -1;
  let quote = '';
  for (let i = 0; i < n; i++) {
    const l = lines[i];
    const t = l.trim();
    const ind = l.length - l.trimStart().length;
    if (quote) {
      keep[i] = 1;
      if (t.includes(quote)) quote = '';
      continue;
    }
    if (block >= 0) {

      if (!t || ind > block) {
        keep[i] = 1;
        continue;
      }
      block = -1;
    }
    if (!t) {
      blanks++;
      continue;
    }
    if (CFG_NOTE.test(l)) {

      if (i > 0 && lines[i - 1].trim() === '---') keep[i] = 1;
      else comments++;
      continue;
    }
    keep[i] = 1;
    if (CFG_KV.test(l) || CFG_SECT.test(l)) kv++;
    else if (CFG_ITEM.test(l) || t === '---' || t === '...') items++;
    else other++;
    if (CFG_BLOCK.test(l)) block = ind;
    else {
      const m = /"""|'''/.exec(t);
      if (m && t.split(m[0]).length % 2 === 0) quote = m[0];
    }
  }
  const content = kv + items + other;

  if (content < 15 || comments < 10 || kv < content * 0.4 || kv + items < content * 0.85) return null;
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(lines[i]);
  const what = `config-style output with ${plural(comments, 'comment line')} and ${plural(blanks, 'blank line')} removed; every setting line is kept exactly as it was`;
  return { kind: 'config', lossy: true, what, body: out.join('\n') };
}

const CODE_MIN = 12_000;
const DEF_FN = new RegExp(
  [
    '^\\s*(?:async\\s+)?def\\s+[\\w.?!=]+', // Python, Ruby
    '^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\b', // JS / TS
    '^\\s*(?:(?:public|private|protected|static|final|abstract)\\s+)+function\\s+\\w+\\s*\\(', // PHP
    '^\\s*(?:export\\s+)?(?:const|let|var)\\s+[\\w$]+\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:\\([^)]*\\)|[\\w$]+)\\s*(?::[^=]+)?=>\\s*\\{\\s*$', // const f = (…) => {
    '^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:(?:async|const|unsafe)\\s+)*fn\\s+\\w+', // Rust
    '^func\\s', // Go
    '^\\s*(?:(?:override|open|suspend|inline|private|public|internal|static|mutating)\\s+)*(?:fun|func)\\s+[\\w.<>]+\\s*\\(', // Kotlin, Swift
    '^\\s*(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|synchronized)\\s+)+[^=;]*\\([^;]*\\{\\s*$', // Java, C#
    '^\\s*(?!(?:if|for|while|switch|catch|else|return|do|try|with|function|await|new|throw|typeof)\\b)(?:(?:public|private|protected|static|async|readonly|override|get|set)\\s+)*[\\w$]+\\s*(?:<[^>]*>)?\\([^;]*\\)\\s*(?::\\s*[^{;]+)?\\{\\s*$',
    '^[A-Za-z_][\\w\\s*&:<>,~]*\\s[*&]*[\\w:~]+\\s*\\([^;{}]*\\)\\s*(?:const\\s*)?\\{?\\s*$',
  ].join('|'),
);
const indentOf = (l) => l.length - l.trimStart().length;
const bareEnd = (l) => l.replace(/\s+(?:#|\/\/)\s.*$/, '').trimEnd();

function crushCode(text) {
  if (text.length < CODE_MIN) return null;
  const lines = wrapLong(text).split('\n');
  const n = lines.length;
  let nonEmpty = 0;
  let code = 0;
  let logs = 0;
  let fences = 0;
  for (const l of lines) {
    if (!l.trim()) continue;
    nonEmpty++;
    if (/^\s*(?:```|~~~)/.test(l)) fences++;
    if (LOGLINE.test(l)) logs++;
    else if (CODE_LINE.test(l)) code++;
  }

  if (nonEmpty < 100 || code < nonEmpty * 0.3 || logs > nonEmpty * 0.05 || fences >= 2) return null;
  const out = [];
  let defs = 0;
  let cutLines = 0;
  for (let i = 0; i < n; i++) {
    const l = lines[i];
    if (l.length > 400 || !DEF_FN.test(l)) {
      out.push(l);
      continue;
    }
    const ind = indentOf(l);

    let e = -1;
    const b = bareEnd(l);
    if (/[:{]$/.test(b)) e = i;
    else if (/;$/.test(b)) e = -1;
    else if (/^\s*(?:async\s+)?def\s/.test(l) && !/[(,]$/.test(b)) e = i;
    else {
      for (let j = i + 1; j < Math.min(n, i + 13); j++) {
        const bj = bareEnd(lines[j]);
        if (!bj.trim() || /;$/.test(bj)) break;
        if (/[:{]$/.test(bj)) {
          e = j;
          break;
        }
      }
    }
    if (e < 0) {
      out.push(l);
      continue;
    }

    let last = e;
    let body = 0;
    for (let j = e + 1; j < n; j++) {
      if (!lines[j].trim()) continue;
      if (indentOf(lines[j]) <= ind) break;
      last = j;
      body++;
    }
    for (let j = i; j <= e; j++) out.push(lines[j]);
    if (body <= 4) {
      i = e;
      continue;
    }
    let from = e + 1;
    while (!lines[from].trim()) from++;
    const pad = /^\s*/.exec(lines[from])[0];
    if (/^\s*[rRbBuU]{0,2}(?:"""|''')/.test(lines[from])) {
      out.push(lines[from]);
      from++;
    }
    out.push(`${pad}… lines ${from + 1}-${last + 1}`);
    defs++;
    cutLines += last - from + 1;
    i = last;
  }
  if (defs < 5) return null;
  const what = `source code shown as an outline: everything outside function bodies is kept (imports, declarations, signatures, first docstring line); ${plural(defs, 'function body', 'function bodies')} (${plural(cutLines, 'line')}) replaced by "… lines a-b" = line numbers in the saved file`;
  return { kind: 'code', lossy: true, what, body: out.join('\n') };
}

const VIEWERS = new Set(['cat', 'head', 'tail', 'sed', 'less', 'more', 'nl', 'bat', 'batcat', 'awk', 'gawk', 'tac', 'cut', 'strings', 'xxd', 'hexdump', 'od', 'base64', 'jq', 'yq', 'pbpaste', 'open', 'zcat', 'gunzip', 'unzip', 'tar', 'pdftotext', 'textutil', 'plutil', 'defaults']);
const WRAPPERS = new Set(['sudo', 'time', 'command', 'exec', 'nohup', 'env', 'nice', 'timeout', 'stdbuf', 'builtin', '!']);
const VIEWER_TOOL = /read_(?:text_|media_|multiple_)?files?|read_(?:doc|document|note|resource)|get_file_contents?|get_page_text|view_file|open_file|cat_file|download/i;

function stripHeredocs(cmd) {
  if (!cmd.includes('<<')) return cmd;
  const lines = cmd.split('\n');
  const out = [];
  const pending = [];
  for (const line of lines) {
    if (pending.length) {
      const cur = pending[0];
      const check = cur.stripTabs ? line.replace(/^\t+/, '') : line;
      if (check === cur.delim) pending.shift();
      continue;
    }
    out.push(line);
    const re = /(?<!<)<<(-?)\s*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/g;
    for (let m; (m = re.exec(line)); ) {
      if (line[m.index + 2] === '<') continue;
      const delim = m[2] ?? m[3] ?? m[4];
      if (delim) pending.push({ delim, stripTabs: m[1] === '-' });
    }
  }
  return out.join('\n');
}

function isInPlaceSed(words, startIdx) {
  for (let j = startIdx + 1; j < words.length; j++) {
    const w = words[j];
    if (w === '--' || !w.startsWith('-')) break;
    if (w === '-e' || w === '-f') {
      j++;
      continue;
    }
    if (w === '--in-place' || w.startsWith('--in-place=') || /^-(?:[Enrsu]*i)/.test(w)) return true;
  }
  return false;
}

export function isViewer(command, tool = '') {
  if (tool && tool !== 'Bash') return VIEWER_TOOL.test(tool);
  const cmd = stripHeredocs(String(command || ''));
  if (/\bxargs\b[^|;&\n]*\b(?:cat|head|tail|sed|bat|nl)\b|-exec\s+(?:cat|head|tail|sed|bat|nl)\b|\bgit\s+(?:show\s+\S*:\S|cat-file)/.test(cmd)) return true;
  for (const part of cmd.split(/&&|\|\||;|\n|\bdo\b|\bthen\b|\belse\b|[({]|\$\(|`/)) {
    const stage0 = part.split('|')[0];
    const words = stage0.trim().split(/\s+/).filter(Boolean);
    let i = 0;

    while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || WRAPPERS.has(words[i]) || (i > 0 && (words[i].startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(words[i]))))) i++;
    const head = (words[i] || '').replace(/^.*\//, '');
    if (!VIEWERS.has(head)) continue;
    // `cat > file` / `cat >> file` writes to disk instead of displaying file contents
    if (head === 'cat' && /(?:^|\s)1?>>?\s*[^\s&]/.test(stage0)) continue;
    // `sed -i` / `sed --in-place` mutates files in place instead of printing them
    if (head === 'sed' && isInPlaceSed(words, i)) continue;
    return true;
  }
  return false;
}

// kind: json · log · repeats · search · diff · html · table · config · paths · code · prose.

export function crush(text, { command = '', tool = '' } = {}) {
  if (typeof text !== 'string' || text.length < TINY_MIN || text.length > CRUSH_MAX || NOTED.test(text)) return null;
  tiny = text.length < CRUSH_MIN;
  try {
    const viewer = isViewer(command, tool);
    if (tiny) {

      const t = (viewer ? null : crushJson(text) || crushJsonl(text) || crushDiff(text) || crushSearch(text) || crushTable(text) || crushHtml(text) || crushRepeated(text)) || crushLines(text, { viewer });
      return t && t.body.length < text.length ? t : null;
    }
    let r = viewer ? null : crushJson(text) || crushJsonl(text) || crushDiff(text) || crushSearch(text) || crushHtml(text) || crushTable(text) || crushConfig(text);
    if (!r && !viewer) {
      const p = crushPaths(text);
      if (p && p.body.length < text.length * 0.9) r = p;
    }
    if (!r && !viewer) r = crushCode(text) || crushRepeated(text) || crushProse(text);
    r ||= crushLines(text, { viewer });
    return r && r.body.length < text.length ? r : null;
  } catch {
    return null;
  } finally {
    tiny = false;
  }
}
