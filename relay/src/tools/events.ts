import { z } from "zod";
import { pool, seqNumber } from "../db.js";
import type { AuthenticatedAgent } from "../auth.js";
import { isRestricted, requireProject } from "../authz.js";
import { filterEventPayloads } from "../refs.js";

export const listEventsSchema = z.object({
  project_id: z.string().min(1),
  since_seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().positive().max(500).optional(),
});

export async function listEvents(caller: AuthenticatedAgent, input: z.infer<typeof listEventsSchema>) {
  await requireProject(pool, caller, input.project_id, "observe");
  const limit = input.limit ?? 100;
  const params: unknown[] = [input.project_id, input.since_seq ?? 0, limit];

  // Restricted callers page by the project-local cursor (migration 009): same ordering
  // guarantee, no global gaps. For them `seq` and `since_seq` mean project_seq.
  const cursor = isRestricted(caller) ? "project_seq" : "seq";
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
    events: rows.map((r) => ({ ...r, seq: seqNumber(r.seq) })),
  };
}
