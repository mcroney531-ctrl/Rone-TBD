import type { AuthenticatedAgent } from "./auth.js";

/**
 * R6 authorization. Every tool resolves the project from the object it
 * touches and calls requireProject() before reading or writing anything.
 *
 * Access is decided by agent identity, never by credential type: a
 * restricted agent gets the same limits whether it authenticated with a
 * bearer token or (later) OAuth. OAuth scopes, when present, can only
 * NARROW the level, never widen it.
 *
 * Denials for a project the caller can't see are "not_found" -- identical
 * to a missing object, so restricted callers can't probe for existence.
 * Tools a level never permits are "tool_not_permitted" (the tool list is
 * public, so that reveals nothing).
 */

export type Level = "observe" | "participate" | "full";
const RANK: Record<Level, number> = { observe: 1, participate: 2, full: 3 };

export const SCOPE_READ = "relay.read";
export const SCOPE_WRITE = "relay.write";

export class NotFoundError extends Error {
  constructor() { super("not_found"); }
}
export class ToolNotPermittedError extends Error {
  constructor() { super("tool_not_permitted"); }
}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rowCount: number | null; rows: any[] }> };

/**
 * Global sequence numbers (messages.seq, events.seq) reveal activity in other projects
 * through their gaps, so restricted callers never receive them (review finding B2).
 */
export function globalSeqFor(caller: AuthenticatedAgent, v: unknown): number | undefined {
  if (isRestricted(caller)) return undefined;
  const n = Number(v as string);
  if (!Number.isSafeInteger(n) || String(v) !== String(n)) throw new Error("seq_out_of_safe_range");
  return n;
}

/** Fails closed: anything other than an explicit "all" is restricted. */
export function isRestricted(caller: AuthenticatedAgent): boolean {
  return caller.scope !== "all";
}

/**
 * The single scope policy. Bearer callers (no oauthScopes) have both. For OAuth
 * callers, relay.write only counts together with relay.read: write-only is nothing.
 */
export function canRead(caller: AuthenticatedAgent): boolean {
  return caller.oauthScopes === undefined || caller.oauthScopes.includes(SCOPE_READ);
}
export function canWrite(caller: AuthenticatedAgent): boolean {
  return caller.oauthScopes === undefined || (caller.oauthScopes.includes(SCOPE_READ) && caller.oauthScopes.includes(SCOPE_WRITE));
}

/** Gate in front of every tool except whoami (mcpServer.ts): no read scope, no tools. */
export function requireReadScope(caller: AuthenticatedAgent): void {
  if (!canRead(caller)) throw new ToolNotPermittedError();
}

/** For "object doesn't exist": restricted callers get the same answer as a denial. */
export function missing(caller: AuthenticatedAgent, legacyMessage: string): Error {
  return isRestricted(caller) ? new NotFoundError() : new Error(legacyMessage);
}

function narrowByScopes(level: Level | null, caller: AuthenticatedAgent): Level | null {
  if (level === null) return null;
  if (!canRead(caller)) return null;
  if (!canWrite(caller) && RANK[level] > RANK.observe) return "observe";
  return level;
}

/** The caller's effective level on a project, or null for no access. */
export async function levelFor(q: Queryable, caller: AuthenticatedAgent, projectId: string): Promise<Level | null> {
  let level: Level | null;
  if (!isRestricted(caller)) {
    level = "full";
  } else {
    const r = await q.query(
      `select access from agent_project_access where agent_id = $1 and project_id = $2`,
      [caller.agentId, projectId]
    );
    level = r.rowCount ? (r.rows[0].access as Level) : null;
  }
  return narrowByScopes(level, caller);
}

/**
 * Throws NotFoundError when the caller has no access to the project at all,
 * ToolNotPermittedError when it can see the project but not at `need`.
 */
export async function requireProject(q: Queryable, caller: AuthenticatedAgent, projectId: string, need: Level): Promise<Level> {
  const level = await levelFor(q, caller, projectId);
  if (level === null) throw new NotFoundError();
  if (RANK[level] < RANK[need]) throw new ToolNotPermittedError();
  return level;
}

/** For calls with no single project (inbox without project_id): the write scope is required to mutate receipts. */
export function requireWriteScope(caller: AuthenticatedAgent): void {
  if (!canWrite(caller)) throw new ToolNotPermittedError();
}

/** Whether this caller may create a project as a side effect (ensureProject). */
export function mayCreateProjects(caller: AuthenticatedAgent): boolean {
  return !isRestricted(caller) && canWrite(caller);
}

/** Tools no restricted level may use (state writes, handoffs, thread resolution). */
export function requireUnrestricted(caller: AuthenticatedAgent): void {
  if (isRestricted(caller)) throw new ToolNotPermittedError();
  // An unrestricted agent arriving through OAuth still needs read and write.
  if (!canWrite(caller)) throw new ToolNotPermittedError();
}

/**
 * Whether `agentId` may receive messages in `projectId`: unrestricted
 * agents always; restricted agents only with participate access.
 */
export async function canReceive(q: Queryable, agentId: string, projectId: string): Promise<boolean> {
  const r = await q.query(
    `select a.scope, apa.access
       from agents a
       left join agent_project_access apa on apa.agent_id = a.agent_id and apa.project_id = $2
      where a.agent_id = $1`,
    [agentId, projectId]
  );
  if (!r.rowCount) return false;
  const row = r.rows[0];
  return row.scope !== "restricted" || row.access === "participate";
}
