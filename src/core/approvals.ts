export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export interface ApprovalState {
  readonly status: ApprovalStatus;
  readonly approvals: readonly string[]; // distinct approvers, insertion order
  readonly createdAt: number;
  readonly ttlSecs: number;
  readonly minApprovals: number;
  readonly allowedApprovers: readonly string[];
}

export type ApprovalEvent =
  | { type: "approve"; approver: string; ts: number }
  | { type: "deny"; approver: string; ts: number }
  | { type: "tick"; ts: number };

export type ApprovalError =
  | { error: "UnknownApprover"; approver: string }
  | { error: "DuplicateApproval"; approver: string }
  | { error: "TerminalState"; status: ApprovalStatus };

export function newApproval(p: {
  createdAt: number; ttlSecs: number; minApprovals: number; allowedApprovers: readonly string[];
}): ApprovalState {
  return { status: "pending", approvals: [], ...p, allowedApprovers: [...p.allowedApprovers] };
}

/** Pure transition. Expiry is checked before applying any event. */
export function transition(s: ApprovalState, e: ApprovalEvent): ApprovalState | ApprovalError {
  if (s.status === "pending" && e.ts >= s.createdAt + s.ttlSecs) {
    const expired: ApprovalState = { ...s, status: "expired" };
    return e.type === "tick" ? expired : { error: "TerminalState", status: "expired" };
  }
  if (e.type === "tick") return s;
  if (s.status !== "pending") return { error: "TerminalState", status: s.status };
  if (!s.allowedApprovers.includes(e.approver)) return { error: "UnknownApprover", approver: e.approver };
  if (e.type === "deny") return { ...s, status: "denied" };
  if (s.approvals.includes(e.approver)) return { error: "DuplicateApproval", approver: e.approver };
  const approvals = [...s.approvals, e.approver];
  return { ...s, approvals, status: approvals.length >= s.minApprovals ? "approved" : "pending" };
}

export function isError(x: ApprovalState | ApprovalError): x is ApprovalError {
  return (x as ApprovalError).error !== undefined;
}
