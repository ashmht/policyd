import type { Decision, HistoryEntry, PolicyDocument, Rule, TxRequest } from "../core/types.js";
import { evaluate } from "../core/evaluate.js";
import { newApproval, transition, isError, type ApprovalState } from "../core/approvals.js";

export interface TxRecord {
  requestId: string;
  seq: number;
  req: TxRequest;
  decision: Decision;           // pinned policyId + policyVersion live here
  status: "executed" | "denied" | "awaiting_approval" | "approval_denied" | "approval_expired" | "denied_at_execution";
  approvalId?: string;
}

export interface StoredResponse { status: number; body: unknown; bodyHash: string }

interface ApprovalRecord { id: string; state: ApprovalState; txRequestId: string }

export class Store {
  private policies = new Map<string, PolicyDocument[]>(); // policyId -> versions (1-indexed)
  private txs = new Map<string, TxRecord>();
  private txOrder: string[] = [];
  private idem = new Map<string, StoredResponse>();
  private approvals = new Map<string, ApprovalRecord>();
  private history: HistoryEntry[] = []; // executed spend only
  private seq = 0;

  // ---- policies (immutable versions) ----
  createPolicyVersion(policyId: string, rules: Rule[], now: number): PolicyDocument {
    const versions = this.policies.get(policyId) ?? [];
    const doc: PolicyDocument = { policyId, version: versions.length + 1, rules, createdAt: now };
    versions.push(Object.freeze(doc));
    this.policies.set(policyId, versions);
    return doc;
  }
  getPolicy(policyId: string, version?: number): PolicyDocument | undefined {
    const versions = this.policies.get(policyId);
    if (!versions) return undefined;
    return version === undefined ? versions[versions.length - 1] : versions[version - 1];
  }

  // ---- idempotency ----
  idemGet(key: string): StoredResponse | undefined { return this.idem.get(key); }
  idemPut(key: string, r: StoredResponse): void { this.idem.set(key, r); }

  // ---- transactions ----
  /** Evaluate against the LATEST policy version; the decision pins the version used. */
  submit(req: TxRequest, policyId: string): TxRecord {
    const policy = this.getPolicy(policyId);
    if (!policy) throw new NotFound(`policy ${policyId}`);
    const decision = evaluate(req, policy, this.history);
    const rec: TxRecord = { requestId: req.requestId, seq: ++this.seq, req, decision, status: "denied" };
    if (decision.outcome === "allow") {
      rec.status = "executed";
      this.history.push({ requestId: req.requestId, asset: req.asset, amount: req.amount, ts: req.ts, outcome: "executed" });
    } else if (decision.outcome === "needs_approval") {
      const rule = policy.rules.find((r) => r.type === "approval_threshold" && r.asset === req.asset);
      if (rule?.type !== "approval_threshold") throw new Error("invariant: needs_approval without threshold rule");
      const id = `apr_${this.seq}`;
      this.approvals.set(id, {
        id,
        txRequestId: req.requestId,
        state: newApproval({ createdAt: req.ts, ttlSecs: rule.ttlSecs, minApprovals: rule.minApprovals, allowedApprovers: rule.approvers }),
      });
      rec.status = "awaiting_approval";
      rec.approvalId = id;
    }
    this.txs.set(req.requestId, rec);
    this.txOrder.push(req.requestId);
    return rec;
  }

  /** Dry-run: identical evaluation path, zero mutation. */
  simulate(req: TxRequest, policyId: string): Decision {
    const policy = this.getPolicy(policyId);
    if (!policy) throw new NotFound(`policy ${policyId}`);
    return evaluate(req, policy, this.history);
  }

  /**
   * Approval decision. On final approve, execute under the PINNED policy version's
   * rules, but re-check spend windows against CURRENT history: two approvals that
   * each fit the cap alone must not both execute.
   */
  decideApproval(approvalId: string, action: "approve" | "deny", approver: string, now: number): TxRecord {
    const ar = this.approvals.get(approvalId);
    if (!ar) throw new NotFound(`approval ${approvalId}`);
    const rec = this.txs.get(ar.txRequestId);
    if (!rec) throw new Error("invariant: approval without tx");
    const next = transition(ar.state, { type: action, approver, ts: now });
    if (isError(next)) throw new Conflict(`${next.error}`);
    ar.state = next;
    if (next.status === "denied") rec.status = "approval_denied";
    if (next.status === "expired") rec.status = "approval_expired";
    if (next.status === "approved") {
      const pinned = this.getPolicy(rec.decision.policyId, rec.decision.policyVersion);
      if (!pinned) throw new Error("invariant: pinned policy version missing");
      const recheck = evaluate({ ...rec.req, ts: now }, pinned, this.history);
      if (recheck.trace.some((t) => t.result === "fail")) {
        rec.status = "denied_at_execution";
        rec.decision = { ...recheck, outcome: "deny" };
      } else {
        rec.status = "executed";
        this.history.push({ requestId: rec.req.requestId, asset: rec.req.asset, amount: rec.req.amount, ts: now, outcome: "executed" });
      }
    }
    return rec;
  }

  tickApproval(approvalId: string, now: number): ApprovalState | undefined {
    const ar = this.approvals.get(approvalId);
    if (!ar) return undefined;
    const next = transition(ar.state, { type: "tick", ts: now });
    if (!isError(next)) {
      ar.state = next;
      const rec = this.txs.get(ar.txRequestId);
      if (rec && next.status === "expired" && rec.status === "awaiting_approval") rec.status = "approval_expired";
    }
    return ar.state;
  }

  getTx(requestId: string): TxRecord | undefined { return this.txs.get(requestId); }
  getApproval(id: string): ApprovalRecord | undefined { return this.approvals.get(id); }
  getHistory(): readonly HistoryEntry[] { return this.history; }

  /** Cursor pagination: cursor is the base64 seq of the last item returned. */
  listTxs(limit: number, cursor?: string): { items: TxRecord[]; nextCursor?: string | undefined } {
    const after = cursor ? Number(Buffer.from(cursor, "base64url").toString()) : 0;
    const items: TxRecord[] = [];
    for (const id of this.txOrder) {
      const t = this.txs.get(id)!;
      if (t.seq > after) items.push(t);
      if (items.length === limit) break;
    }
    const last = items[items.length - 1];
    const more = last !== undefined && this.txOrder.some((id) => this.txs.get(id)!.seq > last.seq);
    return { items, nextCursor: more ? Buffer.from(String(last.seq)).toString("base64url") : undefined };
  }
}

export class NotFound extends Error {}
export class Conflict extends Error {}
