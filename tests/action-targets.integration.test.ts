import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";

const auth = vi.hoisted(() => ({ id: "", role: "admin" }));
vi.mock("@/lib/auth", () => ({ requireStaff: async () => auth }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", () => ({ after: vi.fn() }));

import { db, resetDb } from "@/db";
import { activities, events, matters, staff } from "@/db/schema";
import { setMatterAssignee } from "@/server/actions/matters";
import { setEventStatus, updateEvent } from "@/server/actions/work";

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("action targets", () => {
  const invalidAssignmentMatterId = randomUUID();
  const matterId = randomUUID();
  const activeStaffId = randomUUID();
  const inactiveStaffId = randomUUID();
  const deletedEventId = randomUUID();
  const liveEventId = randomUUID();
  const originalEvent = { title: "Original hearing", kind: "hearing" as const, date: "2026-11-11", syncStatus: "synced" };
  const updatedEvent = { title: "Rescheduled hearing", kind: "hearing" as const, date: "2026-11-12", matterId: null };
  let fixturesCreated = false;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    if (!["127.0.0.1", "localhost"].includes(url.hostname) || url.pathname !== "/cph_test") throw Error("isolated database required");
    auth.id = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(staff).values([
        { id: auth.id, email: `${auth.id}@example.com`, role: auth.role },
        { id: activeStaffId, email: `${activeStaffId}@example.com`, active: true },
        { id: inactiveStaffId, email: `${inactiveStaffId}@example.com`, active: false },
      ]);
      await tx.insert(matters).values(
        [invalidAssignmentMatterId, matterId].map((id) => ({
          id,
          number: `TEST-${id}`,
          displayName: "Assignment test",
          practiceArea: "general",
          matterType: "other",
          stage: "intake",
          assigneeId: auth.id,
        })),
      );
      await tx.insert(events).values([
        { ...originalEvent, id: deletedEventId, deletedAt: new Date() },
        { ...originalEvent, id: liveEventId },
      ]);
    });
    fixturesCreated = true;
  });

  afterAll(async () => {
    try {
      if (fixturesCreated) {
        await db.transaction(async (tx) => {
          await tx.delete(events).where(inArray(events.id, [deletedEventId, liveEventId]));
          await tx.delete(matters).where(inArray(matters.id, [invalidAssignmentMatterId, matterId]));
          await tx.delete(staff).where(inArray(staff.id, [auth.id, activeStaffId, inactiveStaffId]));
        });
      }
    } finally {
      resetDb();
    }
  });

  it("rejects assignment for a missing matter", async () => {
    expect(await setMatterAssignee(randomUUID(), activeStaffId)).toEqual({ ok: false, error: "not_found" });
  });

  it("rejects assignment to missing staff", async () => {
    expect(await setMatterAssignee(invalidAssignmentMatterId, randomUUID())).toEqual({ ok: false, error: "invalid_input" });
  });

  it("rejects deactivated staff and preserves the current assignee", async () => {
    expect(await setMatterAssignee(invalidAssignmentMatterId, inactiveStaffId)).toEqual({ ok: false, error: "invalid_input" });
    expect((await db.query.matters.findFirst({ where: eq(matters.id, invalidAssignmentMatterId) }))?.assigneeId).toBe(auth.id);
  });

  it("assigns active staff, records one activity, and allows unassignment", async () => {
    expect(await setMatterAssignee(matterId, activeStaffId)).toEqual({ ok: true });
    expect((await db.query.matters.findFirst({ where: eq(matters.id, matterId) }))?.assigneeId).toBe(activeStaffId);
    const logs = await db.query.activities.findMany({ where: eq(activities.matterId, matterId) });
    expect(logs).toMatchObject([{ messageKey: "assigneeChanged", authorId: auth.id }]);

    expect(await setMatterAssignee(matterId, null)).toEqual({ ok: true });
    expect((await db.query.matters.findFirst({ where: eq(matters.id, matterId) }))?.assigneeId).toBeNull();
  });

  it("rejects edits to a deleted event and preserves its row", async () => {
    const where = eq(events.id, deletedEventId);
    const before = await db.query.events.findFirst({ where });
    expect(await updateEvent(deletedEventId, updatedEvent)).toEqual({ ok: false, error: "not_found" });
    expect(await db.query.events.findFirst({ where })).toEqual(before);
  });

  it("rejects status changes to a deleted event and preserves its row", async () => {
    const where = eq(events.id, deletedEventId);
    const before = await db.query.events.findFirst({ where });
    expect(await setEventStatus(deletedEventId, "done")).toEqual({ ok: false, error: "not_found" });
    expect(await db.query.events.findFirst({ where })).toEqual(before);
  });

  it("allows edits and status changes to a live event", async () => {
    const where = eq(events.id, liveEventId);
    expect(await updateEvent(liveEventId, updatedEvent)).toEqual({ ok: true });
    expect(await db.query.events.findFirst({ where })).toMatchObject(updatedEvent);
    expect(await setEventStatus(liveEventId, "done")).toEqual({ ok: true });
    expect(await db.query.events.findFirst({ where })).toMatchObject({ status: "done" });
  });
});
