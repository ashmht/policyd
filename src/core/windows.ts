import type { HistoryEntry } from "./types.js";

/** Sum of executed spend for `asset` with ts in (nowTs - windowSecs, nowTs]. Pure bigint. */
export function executedInWindow(
  history: readonly HistoryEntry[],
  asset: string,
  windowSecs: number,
  nowTs: number,
): bigint {
  const from = nowTs - windowSecs;
  let sum = 0n;
  for (const h of history) {
    if (h.asset === asset && h.ts > from && h.ts <= nowTs) sum += BigInt(h.amount);
  }
  return sum;
}
