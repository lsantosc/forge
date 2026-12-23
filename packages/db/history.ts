import {
  historyEvent,
  sessionContext,
  type HistoryEvent,
  type SessionContext,
} from "@forge/contracts";
import { and, eq, desc, gt, lt, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { sessions, events } from "./schema.js";
export type HistoryDB = BunSQLDatabase;
type Scope = { organizationId: string; sessionId: string };
const sessionWhere = (s: Scope) =>
  and(eq(sessions.organization_id, s.organizationId), eq(sessions.id, s.sessionId));
const eventWhere = (s: Scope) =>
  and(eq(events.organization_id, s.organizationId), eq(events.session_id, s.sessionId));
export async function createSession(
  db: HistoryDB,
  organizationId: string,
  stepId: string,
  nativeId: string,
  context: SessionContext,
) {
  const [row] = await db
    .insert(sessions)
    .values({
      organization_id: organizationId,
      step_id: stepId,
      native_id: nativeId,
      context: sessionContext.parse(context),
    })
    .returning({ id: sessions.id });
  return row.id;
}
export async function sessionState(db: HistoryDB, s: Scope, before?: bigint) {
  if (before !== undefined && (before < 0n || before > 9223372036854775807n))
    throw Error("invalid_sequence");
  const [row] = await db.select().from(sessions).where(sessionWhere(s));
  if (!row?.native_id) throw Error("session_not_found");
  const [last] = await db
    .select({ sequence: events.sequence, type: events.type })
    .from(events)
    .where(and(eventWhere(s), before === undefined ? undefined : lt(events.sequence, before)))
    .orderBy(desc(events.sequence))
    .limit(1);
  const next = last ? last.sequence + 1n : 0n;
  if (before !== undefined && next !== before) throw Error("invalid_sequence");
  return {
    nativeId: row.native_id,
    stepId: row.step_id,
    context: sessionContext.parse(row.context),
    next,
    interrupted: !!last && !["completed", "cancelled", "failed", "resumed"].includes(last.type),
  };
}
// One row lock per session serializes both appends and recovery pairs.
export async function appendEvents(db: HistoryDB, s: Scope, start: bigint, batch: HistoryEvent[]) {
  return db.transaction(async (tx) => {
    const [parent] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(sessionWhere(s))
      .for("update");
    if (!parent) throw Error("session_not_found");
    const [last] = await tx
      .select({ sequence: events.sequence })
      .from(events)
      .where(eventWhere(s))
      .orderBy(desc(events.sequence))
      .limit(1);
    const next = last ? last.sequence + 1n : 0n;
    if (start < 0n || start > next || start + BigInt(batch.length) > 9223372036854775808n)
      throw Error("invalid_sequence");
    // A retry can reattach only to the latest confirmed resumption.
    if (batch.at(-1)?.type === "resumed" && next > start + BigInt(batch.length))
      throw Error("sequence_conflict");
    const ids: string[] = [];
    for (const [index, entry] of batch.entries()) {
      const sequence = start + BigInt(index);
      const { type, data } = historyEvent.parse(entry);
      if (sequence < next) {
        const [old] = await tx
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eventWhere(s),
              eq(events.sequence, sequence),
              eq(events.type, type),
              sql`${events.data} is not distinct from ${data === null ? null : JSON.stringify(data)}::jsonb`,
            ),
          );
        if (!old) throw Error("sequence_conflict");
        ids.push(old.id);
      } else {
        const [row] = await tx
          .insert(events)
          .values({
            organization_id: s.organizationId,
            session_id: s.sessionId,
            sequence,
            type,
            data,
          })
          .returning({ id: events.id });
        ids.push(row.id);
      }
    }
    return ids;
  });
}
export async function readHistory(
  db: HistoryDB,
  s: Scope,
  { limit, after }: { limit: number; after?: string },
) {
  const [session] = await db
    .select({ id: sessions.id, context: sessions.context })
    .from(sessions)
    .where(sessionWhere(s));
  if (!session) return;
  const rows = await db
    .select({
      sequence: events.sequence,
      type: events.type,
      data: events.data,
      at: events.occurred_at,
    })
    .from(events)
    .where(and(eventWhere(s), after === undefined ? undefined : gt(events.sequence, BigInt(after))))
    .orderBy(events.sequence)
    .limit(limit + 1);
  const items = rows.slice(0, limit).map(({ sequence, type, data, at }) => {
    const parsed = historyEvent.safeParse({ type, data });
    return {
      sequence: String(sequence),
      occurredAt: at.toISOString(),
      ...(parsed.success ? parsed.data : { type: "unknown" as const, data: null }),
    };
  });
  return {
    session: {
      id: session.id,
      context: session.context === null ? null : sessionContext.parse(session.context),
    },
    items,
    nextCursor: rows.length > limit ? items[limit - 1].sequence : null,
  };
}
