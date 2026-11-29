import { z } from "zod";
import { withTransaction } from "../db.js";
import { newId } from "../id.js";
import { checkIdempotency, hashPayload, resolveConflictingKey } from "../idempotency.js";
import { canReceive, isRestricted, missing, requireProject, ToolNotPermittedError } from "../authz.js";
import { globalSeqFor } from "../authz.js";
import { ensureProject, recordEvent } from "../projects.js";
import type { AuthenticatedAgent } from "../auth.js";

// Plain z.object, deliberately not wrapped in .refine(): the MCP SDK's
// JSON-schema conversion loses per-field type info when the top-level
// schema is a ZodEffects, which left clients with no idea `body` should
// be an object instead of a string. The to_agent_id/broadcast exclusivity
// check that used to live in .refine() is now a runtime check in the
// handler below.
export const sendMessageSchema = z.object({
  project_id: z.string().min(1),
  to_agent_id: z.string().min(1).optional(),
  broadcast: z.boolean().optional(),
  reply_to: z.string().min(1).optional(),
  body: z.record(z.unknown()),
  idempotency_key: z.string().min(1),
});

export type SendMessageInput = z.infer<typeof sendMessageSchema>;

export class ThreadMismatchError extends Error {
  constructor() {
    super("thread_mismatch");
  }
}

export async function sendMessage(
  caller: AuthenticatedAgent,
  input: SendMessageInput
) {
  if (Boolean(input.to_agent_id) === Boolean(input.broadcast)) {
    throw new Error("exactly one of to_agent_id or broadcast must be set");
  }
  // R6: restricted agents send direct messages only.
  if (input.broadcast && isRestricted(caller)) {
    throw new ToolNotPermittedError();
  }

  const requestHash = hashPayload(input);

  return withTransaction(async (client) => {
    let projectId = input.project_id;
    let threadId: string;
    const messageId = newId();

    if (input.reply_to) {
      const parentResult = await client.query(
        `select project_id, thread_id from messages where message_id = $1`,
        [input.reply_to]
      );
      if (parentResult.rowCount === 0) {
        throw missing(caller, "reply_to message not found");
      }
      const parent = parentResult.rows[0];
      // R6: authorize against the parent's project BEFORE comparing it with
      // the input, so a mismatch error can't reveal another project's thread.
      await requireProject(client, caller, parent.project_id, "participate");
      if (input.project_id && input.project_id !== parent.project_id) {
        throw new ThreadMismatchError();
      }
      projectId = parent.project_id;
      threadId = parent.thread_id;
    } else {
      // R6: before ensureProject, so a restricted agent can never create a project.
      await requireProject(client, caller, projectId, "participate");
      threadId = messageId;
    }

    // Authorization runs before the idempotency fast path, so a replay can't
    // hand back a message from a project the caller has since lost access to.
    const existing = await checkIdempotency(
      client,
      "messages",
      "message_id",
      caller.agentId,
      input.idempotency_key,
      requestHash,
      projectId
    );
    if (existing) {
      return {
        message_id: existing.message_id as string,
        thread_id: existing.thread_id as string,
        seq: globalSeqFor(caller, existing.seq),
        replayed: true,
      };
    }

    if (input.to_agent_id && !(await canReceive(client, input.to_agent_id, projectId))) {
      throw new Error("recipient_not_permitted");
    }

    await ensureProject(client, projectId);

    // The unique constraint is the arbiter, not the check above: two
    // concurrent sends with the same key can both pass that check. The loser
    // of the insert gets zero rows and replays the winner (or conflicts).
    // The target is the (agent, project, key) constraint from migration 009, which
    // always ships with this code. (The R4/R5 branch uses a target-free ON CONFLICT
    // so that rolling back to it after 009 keeps sends working.)
    const inserted = await client.query(
      `insert into messages
         (message_id, idempotency_key, request_hash, project_id, thread_id,
          reply_to, from_agent_id, to_agent_id, broadcast, body)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (from_agent_id, project_id, idempotency_key) do nothing
       returning message_id`,
      [
        messageId,
        input.idempotency_key,
        requestHash,
        projectId,
        threadId,
        input.reply_to ?? null,
        caller.agentId,
        input.broadcast ? null : input.to_agent_id,
        Boolean(input.broadcast),
        JSON.stringify(input.body),
      ]
    );

    if (inserted.rowCount === 0) {
      const winner = await resolveConflictingKey(client, "messages", caller.agentId, input.idempotency_key, requestHash, projectId);
      return {
        message_id: winner.message_id as string,
        thread_id: winner.thread_id as string,
        seq: globalSeqFor(caller, winner.seq),
        replayed: true,
      };
    }

    // Recipient audience is frozen at send time. For broadcast, that means
    // every currently-registered agent except the sender — future agents
    // must not retroactively inherit old broadcasts.
    let recipientIds: string[];
    if (input.broadcast) {
      // R6: restricted agents only hear broadcasts in projects they participate in.
      const agentsResult = await client.query(
        `select a.agent_id from agents a
          where a.agent_id != $1
            and (a.scope <> 'restricted'
                 or exists (select 1 from agent_project_access apa
                             where apa.agent_id = a.agent_id and apa.project_id = $2
                               and apa.access = 'participate'))`,
        [caller.agentId, projectId]
      );
      recipientIds = agentsResult.rows.map((r) => r.agent_id as string);
    } else {
      recipientIds = [input.to_agent_id as string];
    }

    for (const recipientId of recipientIds) {
      await client.query(
        `insert into message_receipts (message_id, agent_id, state)
         values ($1, $2, 'pending')`,
        [messageId, recipientId]
      );
    }

    const seqResult = await client.query(
      `select seq from messages where message_id = $1`,
      [messageId]
    );

    await recordEvent(client, projectId, caller.agentId, "message.sent", {
      message_id: messageId,
      thread_id: threadId,
      to_agent_id: input.broadcast ? null : input.to_agent_id,
      broadcast: Boolean(input.broadcast),
    });

    return {
      message_id: messageId,
      thread_id: threadId,
      seq: globalSeqFor(caller, seqResult.rows[0].seq),
      replayed: false,
    };
  });
}
