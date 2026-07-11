import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { evaluate } from "../src/core/evaluate.js";
import { newApproval, transition, isError, type ApprovalState, type ApprovalEvent } from "../src/core/approvals.js";
import { executedInWindow } from "../src/core/windows.js";
import { Store } from "../src/api/store.js";
import type { HistoryEntry, PolicyDocument, Rule, TxRequest } from "../src/core/types.js";

// ---------- arbitraries ----------
const ASSETS = ["USDC", "ETH"] as const;
const ADDRS = ["alice", "bob", "carol", "dave", "eve"] as const;

const arbAmount = fc.bigInt({ min: 1n, max: 1n << 130n }).map(String);
const arbSmallAmount = fc.bigInt({ min: 1n, max: 1000n }).map(String);

const arbRule: fc.Arbitrary<Rule> = fc.oneof(
  fc.record({
    type: fc.constant<"spend_limit">("spend_limit"),
    asset: fc.constantFrom(...ASSETS),
    limit: arbAmount,
    windowSecs: fc.integer({ min: 1, max: 100_000 }),
  }),
  fc.record({
    type: fc.constant<"dest_allowlist">("dest_allowlist"),
    addresses: fc.uniqueArray(fc.constantFrom(...ADDRS), { minLength: 1 }),
  }),
  fc.record({
    type: fc.constant<"method_allowlist">("method_allowlist"),
    contract: fc.constantFrom("0xpool", "0xvault"),
    methods: fc.uniqueArray(fc.constantFrom("swap", "deposit", "withdraw"), { minLength: 1 }),
  }),
  fc.record({
    type: fc.constant<"approval_threshold">("approval_threshold"),
    asset: fc.constantFrom(...ASSETS),
    above: arbAmount,
    approvers: fc.uniqueArray(fc.constantFrom(...ADDRS), { minLength: 1 }),
    minApprovals: fc.integer({ min: 1, max: 3 }),
    ttlSecs: fc.integer({ min: 1, max: 10_000 }),
  }),
);

const arbPolicy: fc.Arbitrary<PolicyDocument> = fc
  .array(arbRule, { maxLength: 6 })
  .map((rules) => ({ policyId: "p1", version: 1, rules, createdAt: 0 }));

const arbTx: fc.Arbitrary<TxRequest> = fc.record({
  requestId: fc.uuid(),
  walletId: fc.constant("w1"),
  asset: fc.constantFrom(...ASSETS),
  amount: arbAmount,
  to: fc.constantFrom(...ADDRS),
  contract: fc.option(fc.constantFrom("0xpool", "0xvault"), { nil: undefined }),
  method: fc.option(fc.constantFrom("swap", "deposit", "withdraw", "rug"), { nil: undefined }),
  ts: fc.integer({ min: 0, max: 1_000_000 }),
}).map((t) => {
  const { calldata: _c, ...rest } = t as TxRequest & { calldata?: string };
  return rest as TxRequest;
});

const arbHistory: fc.Arbitrary<HistoryEntry[]> = fc.array(
  fc.record({
    requestId: fc.uuid(),
    asset: fc.constantFrom(...ASSETS),
    amount: arbAmount,
    ts: fc.integer({ min: 0, max: 1_000_000 }),
    outcome: fc.constant<"executed">("executed"),
  }),
  { maxLength: 20 },
);

// ---------- 1. determinism ----------
describe("evaluate", () => {
  it("is deterministic: same inputs, same decision (deep)", () => {
    fc.assert(
      fc.property(arbTx, arbPolicy, arbHistory, (tx, policy, history) => {
        expect(evaluate(tx, policy, history)).toEqual(evaluate(tx, policy, history));
      }),
    );
  });

  it("denies by default: empty rule set denies everything", () => {
    fc.assert(
      fc.property(arbTx, arbHistory, (tx, history) => {
        const d = evaluate(tx, { policyId: "p", version: 1, rules: [], createdAt: 0 }, history);
        expect(d.outcome).toBe("deny");
      }),
    );
  });

  // ---------- 3. deny dominance under rule permutation ----------
  it("deny dominates needs_approval, invariant under rule order permutation", () => {
    fc.assert(
      fc.property(arbTx, arbPolicy, arbHistory, fc.infiniteStream(fc.nat()), (tx, policy, history, seeds) => {
        const base = evaluate(tx, policy, history);
        const shuffled = [...policy.rules]
          .map((r) => ({ r, k: seeds.next().value as number }))
          .sort((a, b) => a.k - b.k)
          .map((x) => x.r);
        const perm = evaluate(tx, { ...policy, rules: shuffled }, history);
        expect(perm.outcome).toBe(base.outcome); // outcome is order-independent
        if (base.trace.some((t) => t.result === "fail")) expect(base.outcome).toBe("deny");
      }),
    );
  });

  it("emits a complete trace: one entry per rule, no short-circuit", () => {
    fc.assert(
      fc.property(arbTx, arbPolicy, arbHistory, (tx, policy, history) => {
        expect(evaluate(tx, policy, history).trace).toHaveLength(policy.rules.length);
      }),
    );
  });

  // ---------- 7. bigint precision ----------
  it("handles amounts near 2^128 without precision loss", () => {
    const big = (1n << 128n) + 7n;
    const policy: PolicyDocument = {
      policyId: "p", version: 1, createdAt: 0,
      rules: [{ type: "spend_limit", asset: "USDC", limit: String(big), windowSecs: 100 }],
    };
    const tx = (amount: bigint): TxRequest =>
      ({ requestId: "r", walletId: "w", asset: "USDC", amount: String(amount), to: "alice", ts: 50 });
    expect(evaluate(tx(big), policy, []).outcome).toBe("allow");
    expect(evaluate(tx(big + 1n), policy, []).outcome).toBe("deny");
  });
});

// ---------- 2. window safety under interleavings (model-based) ----------
describe("window safety", () => {
  const LIMIT = 1000n;
  const WINDOW = 3600;

  it("aggregate executed spend in any window never exceeds the cap, across submit/approve interleavings", () => {
    const cmd = fc.oneof(
      fc.record({ op: fc.constant<"submit">("submit"), amount: arbSmallAmount, dt: fc.integer({ min: 0, max: 100 }) }),
      fc.record({ op: fc.constant<"approve">("approve"), pick: fc.nat(), approver: fc.constantFrom("alice", "bob"), dt: fc.integer({ min: 0, max: 100 }) }),
    );
    fc.assert(
      fc.property(fc.array(cmd, { minLength: 1, maxLength: 40 }), (cmds) => {
        const store = new Store();
        store.createPolicyVersion("p1", [
          { type: "spend_limit", asset: "USDC", limit: String(LIMIT), windowSecs: WINDOW },
          { type: "approval_threshold", asset: "USDC", above: "500", approvers: ["alice", "bob"], minApprovals: 1, ttlSecs: 999_999 },
        ], 0);
        let now = 1_000_000; // deep into time so windows are well-defined
        const pendingApprovals: string[] = [];
        let i = 0;
        for (const c of cmds) {
          now += c.dt;
          if (c.op === "submit") {
            const rec = store.submit(
              { requestId: `r${i++}`, walletId: "w", asset: "USDC", amount: c.amount, to: "alice", ts: now },
              "p1",
            );
            if (rec.approvalId) pendingApprovals.push(rec.approvalId);
          } else if (pendingApprovals.length > 0) {
            const id = pendingApprovals[c.pick % pendingApprovals.length]!;
            try { store.decideApproval(id, "approve", c.approver, now); } catch { /* terminal */ }
          }
          // THE invariant: at every step, every window position respects the cap
          const h = store.getHistory();
          for (const e of h) {
            expect(executedInWindow(h, "USDC", WINDOW, e.ts)).toBeLessThanOrEqual(LIMIT);
          }
          expect(executedInWindow(h, "USDC", WINDOW, now)).toBeLessThanOrEqual(LIMIT);
        }
      }),
      { numRuns: 60 },
    );
  });

  // ---------- 5. version pinning ----------
  it("executes an approved tx under the PINNED policy version but CURRENT history", () => {
    const store = new Store();
    store.createPolicyVersion("p1", [
      { type: "spend_limit", asset: "USDC", limit: "1000", windowSecs: 3600 },
      { type: "approval_threshold", asset: "USDC", above: "100", approvers: ["alice"], minApprovals: 1, ttlSecs: 999_999 },
    ], 0);
    const a = store.submit({ requestId: "a", walletId: "w", asset: "USDC", amount: "600", to: "x", ts: 1_000_000 }, "p1");
    const b = store.submit({ requestId: "b", walletId: "w", asset: "USDC", amount: "600", to: "x", ts: 1_000_001 }, "p1");
    expect(a.status).toBe("awaiting_approval");
    expect(b.status).toBe("awaiting_approval");
    // v2 tightens the destination allowlist; pinned executions must NOT see it
    store.createPolicyVersion("p1", [{ type: "dest_allowlist", addresses: ["only-this"] }], 5);
    const aDone = store.decideApproval(a.approvalId!, "approve", "alice", 1_000_002);
    expect(aDone.status).toBe("executed"); // pinned v1 has no allowlist; 600 fits under 1000
    expect(aDone.decision.policyVersion).toBe(1);
    // b alone also fit under the cap, but CURRENT history now holds a's 600
    const bDone = store.decideApproval(b.approvalId!, "approve", "alice", 1_000_003);
    expect(bDone.status).toBe("denied_at_execution"); // the race, closed
  });
});

// ---------- 6. approvals: no under-quorum approval; expiry absorbs ----------
describe("approvals state machine", () => {
  const arbEvent: fc.Arbitrary<ApprovalEvent> = fc.oneof(
    fc.record({ type: fc.constant<"approve">("approve"), approver: fc.constantFrom<string>(...ADDRS, "mallory"), ts: fc.integer({ min: 0, max: 5000 }) }),
    fc.record({ type: fc.constant<"deny">("deny"), approver: fc.constantFrom<string>(...ADDRS, "mallory"), ts: fc.integer({ min: 0, max: 5000 }) }),
    fc.record({ type: fc.constant<"tick">("tick"), ts: fc.integer({ min: 0, max: 5000 }) }),
  );

  it("never reaches approved with fewer than minApprovals distinct allowed approvers; terminal states absorb", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...ADDRS), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 2000 }),
        fc.array(arbEvent, { maxLength: 30 }),
        (allowed, minApprovals, ttl, events) => {
          let s: ApprovalState = newApproval({ createdAt: 0, ttlSecs: ttl, minApprovals, allowedApprovers: allowed });
          let terminalAt: string | null = null;
          for (const e of events) {
            const next = transition(s, e);
            if (isError(next)) continue;
            if (terminalAt) expect(next.status).toBe(terminalAt); // absorbing
            s = next;
            if (s.status !== "pending") terminalAt = s.status;
            if (s.status === "approved") {
              const distinctAllowed = new Set(s.approvals.filter((a) => allowed.includes(a as (typeof ADDRS)[number])));
              expect(distinctAllowed.size).toBeGreaterThanOrEqual(minApprovals);
              expect(s.approvals.every((a) => allowed.includes(a as (typeof ADDRS)[number]))).toBe(true);
            }
          }
        },
      ),
    );
  });
});

// ---------- 4. idempotency at the store layer ----------
describe("idempotency semantics", () => {
  it("same key replays the stored response; stored response is stable", () => {
    const store = new Store();
    store.createPolicyVersion("p1", [{ type: "dest_allowlist", addresses: ["alice"] }], 0);
    const rec = store.submit({ requestId: "r1", walletId: "w", asset: "USDC", amount: "5", to: "alice", ts: 10 }, "p1");
    const resp = { status: 201, body: { requestId: rec.requestId, status: rec.status }, bodyHash: "h" };
    store.idemPut("k1", resp);
    expect(store.idemGet("k1")).toEqual(resp);
    expect(store.idemGet("k1")).toBe(store.idemGet("k1"));
  });
});
