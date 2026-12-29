import type { MobileScanCommitLine, MobileScanCommitReceipt } from '@procuremate/shared-types';

/**
 * The server's `scanCommitBodySchema` refuses more than 100 lines per request
 * (`MAX_LINES` in lib/inventory/scan-commit-command.ts). A room bigger than
 * that is still counted whole: it goes as numbered chunks under one room key,
 * each chunk its own replay-safe request.
 */
export const RECOUNT_MAX_LINES = 100;

export type RecountCommitChunk = Readonly<{
  idempotencyKey: string;
  lines: readonly MobileScanCommitLine[];
}>;

/**
 * One request per chunk. A room that fits keeps the bare key so its replay id
 * reads exactly like every other count; a room that does not gets
 * `<key>:<n>`, so a retry after a lost response replays chunk by chunk — the
 * chunks that landed return their original receipt, the rest are written.
 */
export function planRecountCommits(
  lines: readonly MobileScanCommitLine[],
  roomKey: string,
): RecountCommitChunk[] {
  if (lines.length === 0) return [];
  if (lines.length <= RECOUNT_MAX_LINES) return [{ idempotencyKey: roomKey, lines }];
  const chunks: RecountCommitChunk[] = [];
  for (let start = 0; start < lines.length; start += RECOUNT_MAX_LINES) {
    chunks.push({
      idempotencyKey: `${roomKey}:${chunks.length}`,
      lines: lines.slice(start, start + RECOUNT_MAX_LINES),
    });
  }
  return chunks;
}

/** Folds chunk receipts back into the one receipt the summary reads. */
export function mergeRecountReceipts(
  receipts: readonly MobileScanCommitReceipt[],
): MobileScanCommitReceipt {
  const first = receipts[0];
  if (first === undefined) throw new Error('A room count produces at least one receipt');
  return {
    commit_id: first.commit_id,
    room_id: first.room_id,
    line_count: receipts.reduce((sum, receipt) => sum + receipt.line_count, 0),
    applied: receipts.flatMap((receipt) => receipt.applied),
    // Honest only when EVERY chunk replayed: one fresh chunk means this
    // attempt wrote something.
    replayed: receipts.every((receipt) => receipt.replayed),
  };
}
