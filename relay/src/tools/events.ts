import { z } from "zod";
import { pool, seqNumber } from "../db.js";
import type { AuthenticatedAgent } from "../auth.js";
import { isRestricted, requireProject } from "../authz.js";
import { filterEventPayloads } from "../refs.js";

export const listEventsSchema = z.object({
  project_id: z.string().min(1),
  since_seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().positive().max(500).optional(),
  // Echo back the cursor_domain from the previous page. If it no longer matches (the
  // caller's scope changed), the call fails instead of silently skipping events.
  cursor_domain: z.enum(["global", "project"]).optional(),
});

/** The caller's cursor can't be continued safely. `message` is the stable error code. */
export class CursorRestartRequired extends Error {
  readonly hint = "restart from since_seq 0 and de-duplicate by event_id";
}

export async function listEvents(caller: AuthenticatedAgent, input: z.infer<typeof listEventsSchema>) {
  await requireProject(pool, caller, input.project_id, "observe");
  const limit = input.limit ?? 100;
  const params: unknown[] = [input.project_id, input.since_seq ?? 0, limit];

  // Restricted callers page by the project-local cursor (migration 009): same ordering
  // guarantee, no global gaps. For them `seq` and `since_seq` mean project_seq.
  const restricted = isRestricted(caller);
  const cursor = restricted ? "project_seq" : "seq";
  const domain = restricted ? "project" : "global";
  // A cursor from the other domain (the agent's scope changed) would skip events silently.
  if (input.cursor_domain && input.cursor_domain !== domain) {
    throw new CursorRestartRequired("cursor_domain_changed");
  }
  if (restricted && input.since_seq) {
    const max = await pool.query(`select coalesce(max(project_seq), 0) m from events where project_id = $1`, [input.project_id]);
    if (input.since_seq > Number(max.rows[0].m)) {
      throw new CursorRestartRequired("cursor_out_of_range");
    }
  }
  const result = await pool.query(
    `select event_id, ${cursor} as seq, project_id, actor_agent_id, kind, payload, created_at
       from events
      where project_id = $1 and ${cursor} > $2
      order by ${cursor} asc
      limit $3`,
    params
  );

  const rows = await filterEventPayloads(pool, caller, result.rows);
  return {
    cursor_domain: domain,
    events: rows.map((r) => ({ ...r, seq: seqNumber(r.seq) })),
  };
}
