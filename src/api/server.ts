import http from "node:http";
import { createHash } from "node:crypto";
import { Store, NotFound, Conflict } from "./store.js";
import { Rule, TxRequest } from "../core/types.js";
import { z } from "zod";

const CreatePolicyBody = z.object({ policyId: z.string().min(1), rules: z.array(Rule) });
const SubmitBody = z.object({ policyId: z.string().min(1), tx: TxRequest });
const ApprovalBody = z.object({ action: z.enum(["approve", "deny"]), approver: z.string().min(1), ts: z.number().int().nonnegative() });

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export function createServer(store: Store, clock: () => number = () => Math.floor(Date.now() / 1000)) {
  return http.createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body, null, 2));
    };
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const raw = await readBody(req);
      const path = url.pathname;

      if (req.method === "POST" && path === "/v1/policies") {
        const b = CreatePolicyBody.parse(JSON.parse(raw));
        return send(201, store.createPolicyVersion(b.policyId, b.rules, clock()));
      }
      const mPolicy = path.match(/^\/v1\/policies\/([^/]+)$/);
      if (req.method === "GET" && mPolicy) {
        const v = url.searchParams.get("version");
        const doc = store.getPolicy(mPolicy[1]!, v ? Number(v) : undefined);
        return doc ? send(200, doc) : send(404, { error: "not_found" });
      }

      if (req.method === "POST" && path === "/v1/transactions") {
        const key = req.headers["idempotency-key"];
        if (typeof key !== "string" || key.length === 0)
          return send(400, { error: "idempotency_key_required" });
        const bodyHash = hash(raw);
        const prior = store.idemGet(key);
        if (prior) {
          if (prior.bodyHash !== bodyHash) return send(409, { error: "idempotency_key_reused_with_different_body" });
          return send(prior.status, prior.body); // verbatim replay
        }
        const b = SubmitBody.parse(JSON.parse(raw));
        const rec = store.submit(b.tx, b.policyId);
        const status = rec.status === "awaiting_approval" ? 202 : rec.status === "executed" ? 201 : 403;
        const body = { requestId: rec.requestId, status: rec.status, approvalId: rec.approvalId, decision: rec.decision };
        store.idemPut(key, { status, body, bodyHash });
        return send(status, body);
      }

      if (req.method === "POST" && path === "/v1/simulate") {
        const b = SubmitBody.parse(JSON.parse(raw));
        return send(200, store.simulate(b.tx, b.policyId));
      }

      const mApr = path.match(/^\/v1\/approvals\/([^/]+)$/);
      if (req.method === "POST" && mApr) {
        const b = ApprovalBody.parse(JSON.parse(raw));
        const rec = store.decideApproval(mApr[1]!, b.action, b.approver, b.ts);
        return send(200, { requestId: rec.requestId, status: rec.status, decision: rec.decision });
      }

      if (req.method === "GET" && path === "/v1/transactions") {
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), 100);
        const cursor = url.searchParams.get("cursor") ?? undefined;
        return send(200, store.listTxs(limit, cursor));
      }

      return send(404, { error: "not_found" });
    } catch (e) {
      if (e instanceof NotFound) return send(404, { error: "not_found", detail: e.message });
      if (e instanceof Conflict) return send(409, { error: "conflict", detail: e.message });
      if (e instanceof z.ZodError) return send(400, { error: "validation", issues: e.issues });
      if (e instanceof SyntaxError) return send(400, { error: "invalid_json" });
      return send(500, { error: "internal" });
    }
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

if (process.argv[1]?.endsWith("server.js") || process.argv[1]?.endsWith("server.ts")) {
  const store = new Store();
  createServer(store).listen(8402, () => console.log("policyd listening on :8402"));
}
