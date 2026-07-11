import { z } from "zod";

/** Amounts travel as decimal strings, computed as bigint. Never Number. */
export const AmountStr = z.string().regex(/^\d+$/, "amount must be a base-10 unsigned integer string");

export const SpendLimitRule = z.object({
  type: z.literal("spend_limit"),
  asset: z.string().min(1),
  limit: AmountStr,
  windowSecs: z.number().int().positive(),
});

export const DestAllowlistRule = z.object({
  type: z.literal("dest_allowlist"),
  addresses: z.array(z.string().min(1)).min(1),
});

export const MethodAllowlistRule = z.object({
  type: z.literal("method_allowlist"),
  contract: z.string().min(1),
  methods: z.array(z.string().min(1)).min(1),
});

export const ApprovalThresholdRule = z.object({
  type: z.literal("approval_threshold"),
  asset: z.string().min(1),
  above: AmountStr,
  approvers: z.array(z.string().min(1)).min(1),
  minApprovals: z.number().int().positive(),
  ttlSecs: z.number().int().positive(),
});

export const Rule = z.discriminatedUnion("type", [
  SpendLimitRule,
  DestAllowlistRule,
  MethodAllowlistRule,
  ApprovalThresholdRule,
]);
export type Rule = z.infer<typeof Rule>;

export const PolicyDocument = z.object({
  policyId: z.string().min(1),
  version: z.number().int().positive(),
  rules: z.array(Rule),
  createdAt: z.number().int().nonnegative(),
});
export type PolicyDocument = z.infer<typeof PolicyDocument>;

export const TxRequest = z.object({
  requestId: z.string().min(1),
  walletId: z.string().min(1),
  asset: z.string().min(1),
  amount: AmountStr,
  to: z.string().min(1),
  contract: z.string().min(1).optional(),
  method: z.string().min(1).optional(),
  calldata: z.string().optional(),
  ts: z.number().int().nonnegative(),
});
export type TxRequest = z.infer<typeof TxRequest>;

export interface HistoryEntry {
  requestId: string;
  asset: string;
  amount: string;
  ts: number;
  outcome: "executed";
}

export type RuleResult = "pass" | "fail" | "triggered" | "not_applicable";

export interface RuleTrace {
  ruleIndex: number;
  ruleType: Rule["type"];
  result: RuleResult;
  detail: string;
}

export type Outcome = "allow" | "deny" | "needs_approval";

export interface Decision {
  outcome: Outcome;
  trace: RuleTrace[];
  policyId: string;
  policyVersion: number;
}
