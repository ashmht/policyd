/** Slim tx finality machine. The production-grade version (gas escalation,
 *  replace-by-fee races, chaos-tested reorgs) lives in rampledger. */
export type TxState =
  | { kind: "submitted" }
  | { kind: "pending" }
  | { kind: "confirmed"; n: number }
  | { kind: "finalized" }
  | { kind: "dropped" }
  | { kind: "replaced"; by: string };

export type TxEvent =
  | { type: "seen_in_mempool" }
  | { type: "confirmation"; n: number }
  | { type: "reorg" }
  | { type: "finalize_depth_reached" }
  | { type: "dropped" }
  | { type: "replaced"; by: string };

const TERMINAL = new Set(["finalized", "dropped", "replaced"]);

export function step(s: TxState, e: TxEvent): TxState {
  if (TERMINAL.has(s.kind)) return s;
  switch (e.type) {
    case "seen_in_mempool":
      return s.kind === "submitted" ? { kind: "pending" } : s;
    case "confirmation": {
      const cur = s.kind === "confirmed" ? s.n : 0;
      return { kind: "confirmed", n: Math.max(cur, e.n) }; // monotone
    }
    case "reorg":
      return s.kind === "confirmed" ? { kind: "pending" } : s;
    case "finalize_depth_reached":
      return s.kind === "confirmed" ? { kind: "finalized" } : s;
    case "dropped":
      return s.kind === "confirmed" ? s : { kind: "dropped" };
    case "replaced":
      return s.kind === "confirmed" ? s : { kind: "replaced", by: e.by };
  }
}
