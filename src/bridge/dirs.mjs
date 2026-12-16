// Non-blocking, stall-proof filesystem guard.
// Limits concurrent I/O per external volume and applies awake-clock timeouts so
// a disconnected USB/SMB mount cannot starve the Node.js libuv threadpool.
import fs from 'node:fs';
import { externalVolumeOf } from './platform.mjs';

export const QUICK_MS = 1500;
export const UI_MS = 4000;
export const TURN_MS = 20_000;

export const raw = {
  stat: (p) => fs.promises.stat(p),
  readFile: (p, enc) => fs.promises.readFile(p, enc),
  readdir: (p) => fs.promises.readdir(p, { withFileTypes: true }),
  realpath: (p) => fs.promises.realpath(p),
  copyFile: (from, to) => fs.promises.copyFile(from, to),
  open: (p) => fs.promises.open(p, 'r'),
};

export function volumeOf(p) {
  return externalVolumeOf(p);
}

export class DiskStall extends Error {
  constructor(p) {
    const vol = volumeOf(p);
    super(
      vol
        ? `Volume "${vol}" did not respond in time (drive may be stalled or disconnected).`
        : `Filesystem operation timed out while accessing ${p}.`,
    );
    this.name = 'DiskStall';
    this.code = 'ESTALL';
    this.volume = vol;
    this.path = p;
  }
}

export const isStall = (e) => e?.code === 'ESTALL';

function awakeTimer(ms, cb) {
  const step = Math.max(10, Math.min(250, ms / 4));
  let left = ms;
  let last = Date.now();
  const t = setInterval(() => {
    const now = Date.now();
    left -= Math.min(now - last, 2 * step);
    last = now;
    if (left > 0) return;
    clearInterval(t);
    cb();
  }, step);
  t.unref?.();
  return () => clearInterval(t);
}

const PER_VOLUME = 2;
const gates = new Map();

function gateOf(p) {
  const key = volumeOf(p);
  let g = gates.get(key);
  if (!g) gates.set(key, (g = { key, running: 0, late: 0, queue: [] }));
  return g;
}

export const isStalled = (p) => gateOf(p).late > 0;

export function resetGates() {
  gates.clear();
}

function pump(g) {
  while (g.running < PER_VOLUME && g.queue.length) {
    const job = g.queue.shift();
    job.started = true;
    g.running++;
    let pr;
    try {
      pr = Promise.resolve(job.fn());
    } catch (e) {
      pr = Promise.reject(e);
    }
    pr.then(
      (v) => finish(g, job, null, v),
      (e) => finish(g, job, e),
    );
  }
}

function finish(g, job, err, value) {
  g.running--;
  if (job.timedOut) {
    g.late--;
    pump(g);
    return;
  }
  job.cancelTimer?.();
  if (err) job.reject(err);
  else job.resolve(value);
  pump(g);
}

export function guarded(targetPath, fn, { ms = UI_MS } = {}) {
  const g = gateOf(targetPath);
  if (g.late > 0) return Promise.reject(new DiskStall(targetPath));
  return new Promise((resolve, reject) => {
    const job = { fn, resolve, reject, started: false, timedOut: false, cancelTimer: null };
    job.cancelTimer = awakeTimer(ms, () => {
      job.timedOut = true;
      if (job.started) {
        g.late++;
      } else {
        const idx = g.queue.indexOf(job);
        if (idx >= 0) g.queue.splice(idx, 1);
      }
      reject(new DiskStall(targetPath));
    });
    g.queue.push(job);
    pump(g);
  });
}
