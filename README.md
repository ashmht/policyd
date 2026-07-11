# policyd

A wallet policy engine built as an API product. Functional core / imperative shell:
policy evaluation is a pure, total, deterministic function; the HTTP layer owns
clock, storage, and idempotency.

## Why this exists
Programmable transfer controls (spend limits, destination and contract-method
allowlists, multi-party approval thresholds) are the control plane for
non-custodial wallet infrastructure. The hard parts are semantic, not CRUD:

- **Deny-by-default, deny-dominates.** Empty policy denies. Any failing rule
  denies regardless of position or pending approvals. Outcome is invariant
  under rule reordering (property-tested).
- **Complete traces.** Every rule is evaluated (no short-circuit); the decision
  trace is the product, not a debug artifact. `/v1/simulate` runs the identical
  path with zero mutation.
- **Version pinning.** Transactions pin the policy version evaluated at receipt.
  An approval granted after a policy update executes under the *pinned* rules
  but re-checks spend windows against *current* history, so two approvals that
  each fit a cap alone cannot both execute. This race is closed and tested.
- **Idempotency, Stripe-style.** `Idempotency-Key` required on submission; same
  key replays the stored response verbatim, same key with a different body is 409.
- **BigInt end to end.** Amounts near 2^128 don't lose precision.

## API
POST /v1/policies · GET /v1/policies/:id?version= · POST /v1/transactions
(Idempotency-Key) · POST /v1/simulate · POST /v1/approvals/:id ·
GET /v1/transactions?limit&cursor

## Tests
`npm test` — vitest + fast-check. The core property: across arbitrary
interleavings of submissions and approvals, aggregate executed spend within any
window position never exceeds the cap (model-based, 60 runs).

## Non-goals
Real chains, signing, auth, persistence. The production-grade finality machine
(gas escalation, replace-by-fee, chaos-tested reorgs) lives in
[rampledger](https://github.com/ashmht); `src/core/finality.ts` keeps a slim
version to show the state model.
