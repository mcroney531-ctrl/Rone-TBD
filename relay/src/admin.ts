import { Router } from "express";
import { timingSafeEqual } from "node:crypto";
import { generateToken, hashToken, type AuthenticatedAgent } from "./auth.js";
import { pool, withTransaction } from "./db.js";
import { sendMessage } from "./tools/sendMessage.js";
import { getInbox } from "./tools/getInbox.js";
import { ackMessage } from "./tools/ackMessage.js";
import { getThread } from "./tools/getThread.js";

/**
 * One-time bootstrap surface, gated by ADMIN_SECRET. Delete the
 * ADMIN_SECRET variable in Railway once agents are seeded and this
 * whole router fails closed (no secret configured => 503 on every route).
 */
export const adminRouter = Router();

function secretMatches(provided: string | undefined): boolean {
  const expected = process.env.ADMIN_SECRET;
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

adminRouter.use((req, res, next) => {
  if (!process.env.ADMIN_SECRET) {
    res.status(503).json({ error: "admin_routes_disabled" });
    return;
  }
  if (!secretMatches(req.header("x-admin-secret"))) {
    res.status(401).json({ error: "invalid_admin_secret" });
    return;
  }
  next();
});

adminRouter.post("/agents", async (req, res) => {
  const { agent_id, display_name, kind, label, scope, grants } = req.body ?? {};
  if (!agent_id || !display_name || !kind || (scope !== "all" && scope !== "restricted")) {
    res.status(400).json({ error: "agent_id, display_name, kind and scope ('all' or 'restricted') are required" });
    return;
  }
  const grantList: Array<{ project_id: string; access: string }> = Array.isArray(grants) ? grants : [];
  if (grantList.some((g) => !g?.project_id || (g.access !== "observe" && g.access !== "participate"))) {
    res.status(400).json({ error: "grants must be [{ project_id, access: 'observe'|'participate' }]" });
    return;
  }
  const token = generateToken();
  try {
    // One transaction: a restricted agent's scope and grants exist before any token does.
    await withTransaction(async (c) => {
      const existing = await c.query(`select scope from agents where agent_id = $1`, [agent_id]);
      if (existing.rowCount && existing.rows[0].scope !== scope) throw new Error("scope_mismatch_with_existing_agent");
      await c.query(
        `insert into agents (agent_id, display_name, kind, scope) values ($1, $2, $3, $4)
         on conflict (agent_id) do update set display_name = excluded.display_name`,
        [agent_id, display_name, kind, scope]
      );
      for (const g of grantList) {
        const p = await c.query(`select 1 from projects where project_id = $1`, [g.project_id]);
        if (!p.rowCount) throw new Error(`no_such_project:${g.project_id}`);
        await c.query(
          `insert into agent_project_access (agent_id, project_id, access, granted_by) values ($1, $2, $3, 'admin')
           on conflict (agent_id, project_id) do update set access = excluded.access`,
          [agent_id, g.project_id, g.access]
        );
      }
      await c.query(`insert into agent_credentials (agent_id, token_hash, label) values ($1, $2, $3)`, [agent_id, hashToken(token), label ?? `${agent_id}-bootstrap`]);
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "failed" });
    return;
  }
  res.json({ agent_id, scope, token });
});

/**
 * Runs the same seven-step vertical slice as scripts/acceptanceTest.ts,
 * but in-process against the tool functions directly rather than over
 * an MCP transport hop -- lets you verify the deployed contract with one
 * authenticated HTTP call instead of installing the MCP SDK locally.
 * Uses its own unrestricted identities (admin-selftest-a/b), created if missing, so it
 * never acts as a real agent and never depends on one's scope.
 */
adminRouter.post("/self-test", async (_req, res) => {
  const results: Array<{ ok: boolean; label: string; detail?: string }> = [];
  const check = (ok: boolean, label: string, detail?: string) => {
    results.push({ ok, label, detail });
  };

  for (const id of ["admin-selftest-a", "admin-selftest-b"]) {
    await pool.query(`insert into agents (agent_id, display_name, kind, scope) values ($1, $1, 'other', 'all') on conflict do nothing`, [id]);
  }
  const asCaller = (agentId: string): AuthenticatedAgent => ({
    agentId,
    displayName: agentId,
    kind: "other",
    credentialId: "admin-self-test",
    scope: "all",
  });

  try {
    const projectId = `self-test-${Date.now()}`;
    const a = asCaller("admin-selftest-a");
    const b = asCaller("admin-selftest-b");

    const ping = await sendMessage(a, {
      project_id: projectId,
      to_agent_id: "admin-selftest-b",
      body: { text: "ping" },
      idempotency_key: `self-test-ping-${projectId}`,
    });
    check(Boolean(ping.message_id), "A sent ping");

    const inboxB = await getInbox(b, { project_id: projectId });
    const seen = inboxB.messages.find((m) => m.message_id === ping.message_id);
    check(Boolean(seen), "B sees ping in inbox");
    check(seen?.receipt_state === "pulled", "receipt flipped pending -> pulled");

    const pong = await sendMessage(b, {
      project_id: projectId,
      to_agent_id: "admin-selftest-a",
      reply_to: ping.message_id,
      body: { text: "pong" },
      idempotency_key: `self-test-pong-${projectId}`,
    });
    check(pong.thread_id === ping.thread_id, "pong inherits ping's thread_id");

    await ackMessage(b, { message_id: ping.message_id, state: "acknowledged" });

    const thread = await getThread(a, { thread_id: ping.thread_id });
    check(thread.messages.length === 2, "thread has both messages");
    const pingInThread = thread.messages.find((m) => m.message_id === ping.message_id);
    const bReceipt = pingInThread?.receipts.find((r: { agent_id: string; state: string }) => r.agent_id === "admin-selftest-b");
    check(bReceipt?.state === "acknowledged", "B's receipt shows acknowledged");

    const replay = await sendMessage(a, {
      project_id: projectId,
      to_agent_id: "admin-selftest-b",
      body: { text: "ping" },
      idempotency_key: `self-test-ping-${projectId}`,
    });
    check(replay.message_id === ping.message_id && replay.replayed === true, "idempotent replay returns same message, flagged replayed");

    let conflictOk = false;
    try {
      await sendMessage(a, {
        project_id: projectId,
        to_agent_id: "admin-selftest-b",
        body: { text: "different" },
        idempotency_key: `self-test-ping-${projectId}`,
      });
    } catch (err) {
      conflictOk = err instanceof Error && err.message === "idempotency_conflict";
    }
    check(conflictOk, "same key + different payload rejected");

    const aInbox = await getInbox(asCaller("admin-selftest-a"), { project_id: projectId });
    check(Array.isArray(aInbox.messages), "a second identity reads its inbox through the identical contract");

    const allPass = results.every((r) => r.ok);
    res.status(allPass ? 200 : 500).json({ pass: allPass, results });
  } catch (err) {
    res.status(500).json({
      pass: false,
      results,
      error: err instanceof Error ? err.message : String(err),
      hint: "self-test failed; see results",
    });
  }
});
