// Quota Shield — Constant-memory streaming compressor for very large outputs (> 4 MiB).
//
// In-memory `crush()` caps input at CRUSH_MAX (4 MB) to avoid V8 string overhead.
// `StreamCompressor` bridges that gap:
//   - While total bytes <= `threshold` (default 4 MiB), chunks stay buffered so
//     small/medium outputs fall through to full structural compression (JSON,
//     CSV, HTML, grep, diff, log).
//   - The moment total bytes exceed `threshold`, buffered bytes are flushed to a
//     mode-0600 spill file on disk and all subsequent chunks stream directly to
//     disk while bounded in-memory accumulators retain head, tail, errors +
//     adjacent stack frames, warnings, and top repetitive log templates.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isViewer, NOTE_MARK, severityOf, templateOf } from './crush.mjs';

export const STREAM_THRESHOLD = 4_000_000;
const LINE_DISPLAY_CLIP = 360;
const MAX_TEMPLATES = 400;
const STACK_CONT = /^\s+(?:at\s|\.\.\.\s+\d+\s+more|File "|[\^~|])|^\s*Caused by:|^\s*Traceback\b/;

const safeDirId = (id) => {
  const s = String(id || '_').replace(/[^\w-]/g, '_');
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s) ? s.slice(0, 8) : s;
};

const clipLine = (s, max = LINE_DISPLAY_CLIP) =>
  s.length > max + 24 ? `${s.slice(0, max)}…[+${s.length - max} chars]` : s;

const formatBytes = (n) => {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
};

export class StreamCompressor {
  constructor({
    spillDir,
    botId = 'stream',
    command = '',
    tool = 'Bash',
    threshold = STREAM_THRESHOLD,
    headLines = 15,
    tailLines = 25,
    maxErrors = 60,
    maxWarnings = 15,
    maxOutputChars = 7000,
  } = {}) {
    this.spillDir = spillDir || null;
    this.botId = botId;
    this.command = command;
    this.tool = tool;
    this.viewer = isViewer(command, tool);
    this.threshold = Math.max(1024, Number(threshold) || STREAM_THRESHOLD);
    this.headLimit = headLines;
    this.tailLimit = tailLines;
    this.maxErrors = maxErrors;
    this.maxWarnings = maxWarnings;
    this.maxOutputChars = maxOutputChars;

    this.buffered = [];
    this.totalBytes = 0;
    this.totalChars = 0;
    this.streamed = false;
    this.spillFailed = false;

    this._fd = null;
    this._tmpPath = null;
    this._botDir = null;
    this._hash = null;
    this._partial = '';
    this._lineNo = 0;
    this._stackFollow = 0;

    this._head = [];
    this._tail = [];
    this._errors = [];
    this._warnings = [];
    this._errorCount = 0;
    this._warningCount = 0;
    this._templates = new Map();
    this._seenErrKeys = new Set();
  }

  _startStreaming() {
    if (this.streamed || this.spillFailed || this.viewer || !this.spillDir) return false;
    try {
      this._botDir = path.join(this.spillDir, safeDirId(this.botId));
      fs.mkdirSync(this._botDir, { recursive: true, mode: 0o700 });
      const nonce = crypto.randomBytes(6).toString('hex');
      this._tmpPath = path.join(this._botDir, `.stream-${process.pid}-${nonce}.tmp`);
      this._fd = fs.openSync(this._tmpPath, 'w', 0o600);
      if (process.platform !== 'win32') {
        try { fs.fchmodSync(this._fd, 0o600); } catch {}
      }
      this._hash = crypto.createHash('sha1');
      this.streamed = true;
      for (const buf of this.buffered) this._writeAndScan(buf);
      this.buffered = [];
      return true;
    } catch {
      this.spillFailed = true;
      this._cleanupFd();
      return false;
    }
  }

  _cleanupFd() {
    if (this._fd !== null) {
      try { fs.closeSync(this._fd); } catch {}
      this._fd = null;
    }
    if (this._tmpPath) {
      try { fs.rmSync(this._tmpPath, { force: true }); } catch {}
      this._tmpPath = null;
    }
  }

  _ingestLine(line) {
    this._lineNo++;
    const ln = this._lineNo;
    const clipped = clipLine(line);

    if (this._head.length < this.headLimit) {
      this._head.push({ ln, text: clipped });
    }
    this._tail.push({ ln, text: clipped });
    if (this._tail.length > this.tailLimit) this._tail.shift();

    const sev = severityOf(line);
    if (sev === 2) {
      this._errorCount++;
      this._stackFollow = 4;
      const key = templateOf(line).slice(0, 120);
      if (this._errors.length < this.maxErrors && !this._seenErrKeys.has(`${key}|${this._errors.length < 20 ? ln : 'd'}`)) {
        this._seenErrKeys.add(`${key}|${this._errors.length < 20 ? ln : 'd'}`);
        this._errors.push({ ln, text: clipped });
      }
    } else if (this._stackFollow > 0 && STACK_CONT.test(line)) {
      this._stackFollow--;
      if (this._errors.length < this.maxErrors + 20) {
        this._errors.push({ ln, text: clipped, stack: true });
      }
    } else {
      this._stackFollow = 0;
      if (sev === 1) {
        this._warningCount++;
        if (this._warnings.length < this.maxWarnings) {
          this._warnings.push({ ln, text: clipped });
        }
      }
    }

    if (line.trim()) {
      const tpl = templateOf(clipped).slice(0, 140);
      const prev = this._templates.get(tpl);
      if (prev !== undefined) this._templates.set(tpl, prev + 1);
      else if (this._templates.size < MAX_TEMPLATES) this._templates.set(tpl, 1);
    }
  }

  _writeAndScan(buf) {
    fs.writeSync(this._fd, buf);
    this._hash.update(buf);
    const str = buf.toString('utf8');
    this.totalChars += str.length;
    const combined = this._partial + str;
    const parts = combined.split('\n');
    this._partial = parts.pop() || '';
    for (const line of parts) this._ingestLine(line);
  }

  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (!buf.length) return;
    this.totalBytes += buf.length;

    if (this.streamed) {
      this._writeAndScan(buf);
      return;
    }

    this.buffered.push(buf);
    if (!this.viewer && this.spillDir && !this.spillFailed && this.totalBytes > this.threshold) {
      this._startStreaming();
    }
  }

  finish() {
    if (!this.streamed) {
      const text = Buffer.concat(this.buffered).toString('utf8');
      this.buffered = [];
      return { streamed: false, text, totalBytes: this.totalBytes };
    }

    if (this._partial.length) {
      this._ingestLine(this._partial);
      this._partial = '';
    }

    const digest = this._hash.digest('hex').slice(0, 10);
    const spillFile = path.join(this._botDir, `${digest}.txt`);
    try {
      fs.closeSync(this._fd);
      this._fd = null;
      fs.renameSync(this._tmpPath, spillFile);
      this._tmpPath = null;
      if (process.platform !== 'win32') {
        try { fs.chmodSync(spillFile, 0o600); } catch {}
      }
    } catch (err) {
      this._cleanupFd();
      throw err;
    }

    const totalLines = this._lineNo;
    const linesStr = `${totalLines.toLocaleString('en-US')} line${totalLines === 1 ? '' : 's'}`;
    const summaryBits = [
      `streamed ${linesStr} (${formatBytes(this.totalBytes)})`,
      `${this._errorCount.toLocaleString('en-US')} error${this._errorCount === 1 ? '' : 's'}`,
      `${this._warningCount.toLocaleString('en-US')} warning${this._warningCount === 1 ? '' : 's'}`,
    ];
    const header = `[${NOTE_MARK}: ${summaryBits.join(', ')}. Full output (${linesStr}): ${spillFile} — Grep it or Read part of it]`;

    const sections = [header];
    const usedLines = new Set();

    if (this._head.length) {
      sections.push(`--- Head (lines 1-${this._head[this._head.length - 1].ln}) ---`);
      for (const h of this._head) {
        usedLines.add(h.ln);
        sections.push(`${h.ln}: ${h.text}`);
      }
    }

    const unseenErrors = this._errors.filter((e) => !usedLines.has(e.ln));
    if (unseenErrors.length) {
      sections.push(`--- Errors & stack frames (${this._errorCount} total error lines) ---`);
      for (const e of unseenErrors) {
        usedLines.add(e.ln);
        sections.push(`${e.ln}: ${e.text}`);
      }
    }

    const unseenWarns = this._warnings.filter((w) => !usedLines.has(w.ln));
    if (unseenWarns.length && sections.join('\n').length < this.maxOutputChars * 0.7) {
      sections.push(`--- Sample warnings (${this._warningCount} total) ---`);
      for (const w of unseenWarns.slice(0, 8)) {
        usedLines.add(w.ln);
        sections.push(`${w.ln}: ${w.text}`);
      }
    }

    const topTemplates = [...this._templates.entries()]
      .filter(([, c]) => c >= 5)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);
    if (topTemplates.length) {
      sections.push('--- Most frequent log patterns ---');
      for (const [tpl, count] of topTemplates) {
        sections.push(`  (${count.toLocaleString('en-US')}x) ${tpl}`);
      }
    }

    const unseenTail = this._tail.filter((t) => !usedLines.has(t.ln));
    if (unseenTail.length) {
      sections.push(`--- Tail (lines ${unseenTail[0].ln}-${unseenTail[unseenTail.length - 1].ln}) ---`);
      for (const t of unseenTail) sections.push(`${t.ln}: ${t.text}`);
    }

    let text = sections.join('\n');
    if (text.length > this.maxOutputChars) {
      text = text.slice(0, this.maxOutputChars) + `\n[… truncated summary; read ${spillFile} for full output]`;
    }
    const saved = Math.max(0, this.totalChars - text.length);
    return {
      streamed: true,
      text,
      spillFile,
      totalLines,
      totalBytes: this.totalBytes,
      totalChars: this.totalChars,
      errors: this._errorCount,
      warnings: this._warningCount,
      saved,
    };
  }

  abort() {
    this.buffered = [];
    this._cleanupFd();
  }
}

export async function compressStream(readable, options = {}) {
  const sc = new StreamCompressor(options);
  try {
    for await (const chunk of readable) sc.push(chunk);
    return sc.finish();
  } catch (err) {
    sc.abort();
    throw err;
  }
}
