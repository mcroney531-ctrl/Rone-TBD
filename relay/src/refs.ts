import type { AuthenticatedAgent } from "./auth.js";
import { isRestricted, levelFor } from "./authz.js";

/**
 * Structured cross-object references: handoffs.supersedes, thread_resolutions.decision_ref,
 * and the same fields inside event payloads.
 *
 * Two rules (review finding B4):
 *  1. On write, a structured reference must point inside the same project. Unrestricted
 *     authors get an error instead of silently linking a project to another one.
 *  2. On read, a restricted caller never sees a reference whose target it can't read.
 *     This also covers rows written before rule 1 existed.
 *
 * What this does NOT cover, deliberately: free text and arbitrary JSON (message bodies,
 * handoff context, decision notes). An unrestricted agent can always copy information
 * into a project a restricted agent reads. Access checks can't prevent that, and this
 * module doesn't pretend to. That is a trust assumption about unrestricted authors.
 */

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rowCount: number | null; rows: any[] }> };
export type DecisionRef = { type: "project_state" | "handoff" | "message" | "external"; ref: string; note?: string };

/**
 * The project a handoff or message reference points into, or null if the target is unknown.
 * project_state references name a field of the thread's *own* project state (for example
 * "repo_context"), so they never point elsewhere; external references are free text.
 */
export async function refProject(q: Queryable, ref: DecisionRef): Promise<string | null> {
  if (ref.type === "handoff") return (await q.query(`select project_id from handoffs where handoff_id = $1`, [ref.ref])).rows[0]?.project_id ?? null;
  if (ref.type === "message") return (await q.query(`select project_id from messages where message_id = $1`, [ref.ref])).rows[0]?.project_id ?? null;
  return null;
}

export class CrossProjectReferenceError extends Error {
  constructor(field: string) { super(`${field}_must_be_in_the_same_project`); }
}

/** Rule 1 for decision_ref. External references are free text and pass. */
export async function assertSameProjectDecisionRef(q: Queryable, ref: DecisionRef | undefined, projectId: string): Promise<void> {
  if (!ref || ref.type === "external" || ref.type === "project_state") return;
  const target = await refProject(q, ref);
  if (target !== projectId) throw new CrossProjectReferenceError("decision_ref");
}

/** Rule 1 for supersedes. */
export async function assertSameProjectSupersedes(q: Queryable, supersedes: string | undefined | null, projectId: string): Promise<void> {
  if (!supersedes) return;
  const target = (await q.query(`select project_id from handoffs where handoff_id = $1`, [supersedes])).rows[0]?.project_id;
  if (target !== projectId) throw new CrossProjectReferenceError("supersedes");
}

/** Rule 2: may this caller see a reference into `targetProject`? */
async function visible(q: Queryable, caller: AuthenticatedAgent, targetProject: string | null, cache: Map<string, boolean>): Promise<boolean> {
  if (!isRestricted(caller)) return true;
  if (targetProject === null) return false; // unknown target: say nothing
  if (!cache.has(targetProject)) cache.set(targetProject, (await levelFor(q, caller, targetProject)) !== null);
  return cache.get(targetProject)!;
}

/** Filters `supersedes` on handoff rows for restricted callers. */
export async function filterRefs<T extends { supersedes?: string | null }>(q: Queryable, caller: AuthenticatedAgent, rows: T[]): Promise<T[]> {
  if (!isRestricted(caller)) return rows;
  const cache = new Map<string, boolean>();
  const out: T[] = [];
  for (const r of rows) {
    if (r.supersedes) {
      const target = (await q.query(`select project_id from handoffs where handoff_id = $1`, [r.supersedes])).rows[0]?.project_id ?? null;
      out.push((await visible(q, caller, target, cache)) ? r : { ...r, supersedes: null });
    } else out.push(r);
  }
  return out;
}

/** Filters a decision_ref value (resolution rows, event payloads) for restricted callers. */
export async function filterDecisionRef(q: Queryable, caller: AuthenticatedAgent, ref: unknown, cache = new Map<string, boolean>()): Promise<unknown> {
  if (!isRestricted(caller) || ref === null || ref === undefined) return ref;
  const r = ref as DecisionRef;
  if (r.type === "external" || r.type === "project_state") return ref; // free text / the caller's own project
  return (await visible(q, caller, await refProject(q, r), cache)) ? ref : null;
}

/** Filters structured references inside event payloads for restricted callers. */
export async function filterEventPayloads<T extends { payload?: any }>(q: Queryable, caller: AuthenticatedAgent, events: T[]): Promise<T[]> {
  if (!isRestricted(caller)) return events;
  const cache = new Map<string, boolean>();
  const out: T[] = [];
  for (const e of events) {
    const p = e.payload ?? {};
    if (!("decision_ref" in p) && !("supersedes" in p)) { out.push(e); continue; }
    const next = { ...p };
    if ("decision_ref" in next) next.decision_ref = await filterDecisionRef(q, caller, next.decision_ref, cache);
    if ("supersedes" in next && next.supersedes) {
      const target = (await q.query(`select project_id from handoffs where handoff_id = $1`, [next.supersedes])).rows[0]?.project_id ?? null;
      if (!(await visible(q, caller, target, cache))) next.supersedes = null;
    }
    out.push({ ...e, payload: next });
  }
  return out;
}
