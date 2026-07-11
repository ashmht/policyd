import type { Decision, HistoryEntry, PolicyDocument, RuleTrace, TxRequest } from "./types.js";
import { executedInWindow } from "./windows.js";

/**
 * Pure, total, deterministic policy evaluation.
 * - Deny-by-default: a policy with zero rules denies everything.
 * - Rules combine with AND; every rule is evaluated (no short-circuit) so the
 *   trace is complete — the trace is the product, not a debugging afterthought.
 * - Precedence: any 'fail' => deny, regardless of position or approvals.
 *   Otherwise any 'triggered' approval_threshold => needs_approval. Else allow.
 */
export function evaluate(req: TxRequest, policy: PolicyDocument, history: readonly HistoryEntry[]): Decision {
  const trace: RuleTrace[] = policy.rules.map((rule, ruleIndex) => {
    switch (rule.type) {
      case "spend_limit": {
        if (rule.asset !== req.asset)
          return { ruleIndex, ruleType: rule.type, result: "not_applicable" as const, detail: `rule asset ${rule.asset} != tx asset ${req.asset}` };
        const spent = executedInWindow(history, rule.asset, rule.windowSecs, req.ts);
        const would = spent + BigInt(req.amount);
        const limit = BigInt(rule.limit);
        return would <= limit
          ? { ruleIndex, ruleType: rule.type, result: "pass" as const, detail: `spent ${spent} + ${req.amount} <= limit ${rule.limit} in ${rule.windowSecs}s` }
          : { ruleIndex, ruleType: rule.type, result: "fail" as const, detail: `spent ${spent} + ${req.amount} > limit ${rule.limit} in ${rule.windowSecs}s` };
      }
      case "dest_allowlist": {
        return rule.addresses.includes(req.to)
          ? { ruleIndex, ruleType: rule.type, result: "pass" as const, detail: `${req.to} in allowlist` }
          : { ruleIndex, ruleType: rule.type, result: "fail" as const, detail: `${req.to} not in allowlist of ${rule.addresses.length}` };
      }
      case "method_allowlist": {
        if (req.contract === undefined)
          return { ruleIndex, ruleType: rule.type, result: "not_applicable" as const, detail: "tx is not a contract call" };
        if (req.contract !== rule.contract)
          return { ruleIndex, ruleType: rule.type, result: "not_applicable" as const, detail: `rule contract ${rule.contract} != tx contract ${req.contract}` };
        return req.method !== undefined && rule.methods.includes(req.method)
          ? { ruleIndex, ruleType: rule.type, result: "pass" as const, detail: `${req.method} allowed on ${rule.contract}` }
          : { ruleIndex, ruleType: rule.type, result: "fail" as const, detail: `${req.method ?? "<none>"} not allowed on ${rule.contract}` };
      }
      case "approval_threshold": {
        if (rule.asset !== req.asset)
          return { ruleIndex, ruleType: rule.type, result: "not_applicable" as const, detail: `rule asset ${rule.asset} != tx asset ${req.asset}` };
        return BigInt(req.amount) > BigInt(rule.above)
          ? { ruleIndex, ruleType: rule.type, result: "triggered" as const, detail: `${req.amount} > ${rule.above}: requires ${rule.minApprovals} approval(s)` }
          : { ruleIndex, ruleType: rule.type, result: "pass" as const, detail: `${req.amount} <= ${rule.above}` };
      }
    }
  });

  let outcome: Decision["outcome"];
  if (policy.rules.length === 0) outcome = "deny"; // deny-by-default
  else if (trace.some((t) => t.result === "fail")) outcome = "deny"; // deny dominates
  else if (trace.some((t) => t.result === "triggered")) outcome = "needs_approval";
  else outcome = "allow";

  return { outcome, trace, policyId: policy.policyId, policyVersion: policy.version };
}
