# policyd — wallet policy engine as an API product (TypeScript)

Functional core / imperative shell. Core is pure and deterministic; shell owns clock, storage, HTTP.

## Core (src/core/) — pure, no I/O, no Date.now()

types.ts (zod schemas + inferred types)
- Rule = spend_limit {asset, limit (bigint as string), windowSecs} | dest_allowlist {addresses[]} | method_allowlist {contract, methods[]} | approval_threshold {asset, above (bigint str), approvers[], minApprovals, ttlSecs}
- PolicyDocument {policyId, version (int), rules: Rule[], createdAt}. Policies are immutable; new version = new document.
- TxRequest {requestId, walletId, asset, amount (bigint str), to, contract?, method?, calldata?, ts}
- Decision {outcome: 'allow'|'deny'|'needs_approval', trace: RuleTrace[], policyId, policyVersion}
  RuleTrace {ruleIndex, ruleType, result: 'pass'|'fail'|'triggered', detail}
- HistoryEntry {requestId, asset, amount, ts, outcome: 'executed'} — only executed spend counts toward windows.

evaluate.ts
- evaluate(req, policy, history): Decision
- Semantics: deny-by-default (no rules => deny). Rules evaluated in array order; ALL applicable rules must pass (AND). approval_threshold triggering => needs_approval unless another rule already denied (deny wins over needs_approval). Full trace always emitted, including rules after a failure (evaluation is total, not short-circuit — traces are the product).
- Window math in windows.ts: executedInWindow(history, asset, windowSecs, nowTs) — sum of executed amounts with ts in (nowTs - windowSecs, nowTs]. BigInt arithmetic throughout; never Number for amounts.

approvals.ts — pure transitions
- ApprovalState {status: 'pending'|'approved'|'denied'|'expired', approvals: Set<approver>, createdAt, ttlSecs, minApprovals, allowedApprovers}
- transition(state, event {type:'approve'|'deny', approver, ts} | {type:'tick', ts}): new state or typed error (UnknownApprover, DuplicateApproval, TerminalState). Expiry checked on every event: ts >= createdAt+ttl => expired before applying.

finality.ts — slim: submitted → pending → confirmed(n) → finalized | dropped | replaced. Monotone n; reorg event can send confirmed(n) back to pending. (Full version lives in rampledger; keep this ~60 lines.)

## Shell (src/api/)

store.ts — in-memory Maps: policies by (id, version) + latest pointer; tx records; idempotency: key -> frozen response; approvals; history (executed only).
server.ts — node:http, JSON. Endpoints:
- POST /v1/policies {policyId?, rules} → creates version (auto-increment). GET /v1/policies/:id[?version=]
- POST /v1/transactions — headers: Idempotency-Key required. Evaluates against LATEST policy version at receipt; response embeds pinned {policyId, policyVersion}. allow => append to history as executed (execution is stubbed). needs_approval => creates approval, returns 202 {approvalId}.
- POST /v1/simulate — same body, never mutates history/approvals, returns Decision with trace.
- POST /v1/approvals/:id {action, approver} — on final approval, execute under the PINNED policy version but re-check spend windows against CURRENT history at execution time (the race: two pending approvals can't both fit under the cap; second re-check must deny).
- GET /v1/transactions?limit&cursor — cursor = opaque base64 of last id.
- Idempotency: same key + same body => replay stored response verbatim; same key + different body => 409.

## Tests (test/, vitest + fast-check) — the point of the repo
1. determinism: ∀ (req, policy, history): evaluate twice ≡ (fc.assert with arbitraries for rules/requests).
2. window safety: ∀ interleavings of concurrent submissions (model-based fc: commands Submit/Approve/Tick): sum of executed spend in any window ≤ limit. THE core property.
3. deny dominance: if any non-approval rule fails, outcome is 'deny' regardless of rule order permutation.
4. idempotency: replaying any prefix of requests with same keys yields identical store state.
5. version pinning: policy updated between needs_approval and final approve => execution decision uses pinned version rules but current history.
6. approvals: no path to 'approved' with < minApprovals distinct allowed approvers; expired absorbs.
7. bigint: amounts near 2^128 don't lose precision.

## Non-goals: real chains, signing, auth, persistence. README states each and where the real version lives (rampledger).
