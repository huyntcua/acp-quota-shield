// Safe on-demand recall over Quota Shield spill-to-disk files.
// Enforces strict directory containment (realpath) so agents can only inspect
// full outputs written by Quota Shield inside the configured spill directory.
import fs from 'node:fs';
import path from 'node:path';

const MAX_READ_LINES = 400;
const MAX_READ_CHARS = 32_000;
const MAX_GREP_HITS = 100;

function assertInsideSpillDir(spillDir, targetPath) {
  if (!spillDir || typeof spillDir !== 'string') {
    throw new Error('Spill directory is not configured.');
  }
  if (!targetPath || typeof targetPath !== 'string') {
    throw new Error('Missing spill file path.');
  }
  const baseReal = fs.realpathSync(path.resolve(spillDir));
  const resolved = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(baseReal, targetPath);
  const fileReal = fs.realpathSync(resolved);
  const rel = path.relative(baseReal, fileReal);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('Access denied: path is outside the Quota Shield spill directory.');
  }
  const st = fs.statSync(fileReal);
  if (!st.isFile()) {
    throw new Error('Target spill path is not a regular file.');
  }
  return fileReal;
}

/**
 * Read a bounded 1-based inclusive line range from a Quota Shield spill file.
 */
export function readSpillSlice(spillDir, filePath, { startLine = 1, endLine = null, maxChars = MAX_READ_CHARS } = {}) {
  const safePath = assertInsideSpillDir(spillDir, filePath);
  const content = fs.readFileSync(safePath, 'utf8');
  const lines = content.split('\n');
  const totalLines = lines.length;
  const start = Math.max(1, Math.min(totalLines, Number.isInteger(startLine) ? startLine : 1));
  const requestedEnd = Number.isInteger(endLine) && endLine >= start ? endLine : start + MAX_READ_LINES - 1;
  const clampedEnd = Math.min(totalLines, start + MAX_READ_LINES - 1, requestedEnd);

  const out = [];
  let chars = 0;
  let actualEnd = start - 1;
  for (let i = start; i <= clampedEnd; i++) {
    const formatted = `${i}: ${lines[i - 1]}`;
    if (out.length > 0 && chars + formatted.length + 1 > maxChars) break;
    out.push(formatted);
    chars += formatted.length + 1;
    actualEnd = i;
  }

  return {
    file: safePath,
    startLine: start,
    endLine: actualEnd,
    totalLines,
    truncated: actualEnd < totalLines,
    text: out.join('\n'),
  };
}

/**
 * Search a Quota Shield spill file by literal substring or simple case-insensitive match.
 */
export function grepSpill(spillDir, filePath, query, { ignoreCase = true, context = 0, maxHits = MAX_GREP_HITS } = {}) {
  if (typeof query !== 'string' || !query.length) {
    throw new Error('Search query must be a non-empty string.');
  }
  const safePath = assertInsideSpillDir(spillDir, filePath);
  const lines = fs.readFileSync(safePath, 'utf8').split('\n');
  const needle = ignoreCase ? query.toLowerCase() : query;
  const ctx = Math.max(0, Math.min(5, Number.isInteger(context) ? context : 0));
  const limit = Math.max(1, Math.min(MAX_GREP_HITS, Number.isInteger(maxHits) ? maxHits : MAX_GREP_HITS));

  const hitIndexes = [];
  for (let i = 0; i < lines.length; i++) {
    const hay = ignoreCase ? lines[i].toLowerCase() : lines[i];
    if (hay.includes(needle)) {
      hitIndexes.push(i);
      if (hitIndexes.length >= limit) break;
    }
  }

  const included = new Set();
  for (const idx of hitIndexes) {
    for (let j = Math.max(0, idx - ctx); j <= Math.min(lines.length - 1, idx + ctx); j++) {
      included.add(j);
    }
  }
  const sorted = [...included].sort((a, b) => a - b);
  const formatted = [];
  let prev = -2;
  for (const idx of sorted) {
    if (prev >= 0 && idx > prev + 1) formatted.push('--');
    const mark = hitIndexes.includes(idx) ? ':' : '-';
    formatted.push(`${idx + 1}${mark} ${lines[idx]}`);
    prev = idx;
  }

  return {
    file: safePath,
    matches: hitIndexes.length,
    totalLines: lines.length,
    text: formatted.join('\n'),
  };
}

/**
 * List recent spill files inside the spill directory (useful for diagnostics).
 */
export function listSpillFiles(spillDir, { limit = 50 } = {}) {
  if (!spillDir || !fs.existsSync(spillDir)) return [];
  const baseReal = fs.realpathSync(path.resolve(spillDir));
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /^[0-9a-f]{10}\.(?:txt|html)$/.test(entry.name)) {
        const st = fs.statSync(full);
        found.push({ file: full, sizeBytes: st.size, modifiedAt: st.mtimeMs });
      }
    }
  };
  walk(baseReal);
  found.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return found.slice(0, limit);
}
