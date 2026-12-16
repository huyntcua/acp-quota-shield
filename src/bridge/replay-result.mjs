// SHA-256 integrity proofs and safe UTF-16 pagination for sidecar tool outputs
// referenced during cold session replay.
import { createHash } from 'node:crypto';

export const REFERENCE_TOOLS = new Set(['Bash', 'Grep', 'Glob']);
export const MIN_RESULT_LENGTH = 800;

export function resultProof(text) {
  return { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
}

export function detailProblem(entry, detail, chat) {
  if (!entry?.resultProof) return 'missing-proof';
  if (
    !chat ||
    entry.convId !== chat ||
    entry.botId !== chat ||
    !Number.isSafeInteger(entry.seq) ||
    entry.seq < 0 ||
    !entry.id ||
    detail?.entryId !== entry.id ||
    detail?.chat !== chat ||
    detail?.seq !== entry.seq
  ) {
    return 'missing-or-stale-detail';
  }
  if (
    typeof detail.result !== 'string' ||
    Buffer.byteLength(detail.result) !== entry.resultProof.bytes ||
    resultProof(detail.result).sha256 !== entry.resultProof.sha256
  ) {
    return 'incomplete-detail';
  }
  return null;
}

export function resultPage(text, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) {
    throw new Error('Offset is out of range for tool output.');
  }
  let end = Math.min(text.length, offset + 4096);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  return { result: text.slice(offset, end), next_offset: end < text.length ? end : null };
}
