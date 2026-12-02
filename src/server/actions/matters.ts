"use server";
import { after } from "next/server";
import { and, eq, max, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { checklistItems, contacts, events, staff, ledgerEntries, matterParties, matters, intakeDrafts, intakeSubmissions, matterFolders } from "@/db/schema";
import { areaConfig, buildDisplayName, isFinalStage, optionLabel, PARTY_ROLES, stageLabel, stagesFor } from "@/config/practice-areas";
import { requireAdmin, requireStaff } from "@/lib/auth";
import { todayISO } from "@/lib/dates";
import { enqueueFolder, discoverFolder } from "@/lib/folders/service";
import { syncEvent } from "@/lib/google/calendar";
import { formatCents } from "@/lib/money";
import { contactInput, intakeInput, matterCoreInput, partyInput, type IntakeInput } from "@/server/schemas";
import { getSettings } from "@/server/queries/settings";
import { fail, type ActionResult } from "@/server/types";
import { contactValues } from "@/server/contact-values";
import { logActivity, nextMatterNumber, revalidateAll } from "./_helpers";
import { personName, udPartyNames, type PartyName } from "@/lib/ud-parties";
import { diffMatter } from "@/lib/matter-changes";

function cleanDetails(area: string, details: Record<string, string>) {
  const allowed = new Set(areaConfig(area).fields.map((f) => f.key));
  return Object.fromEntries(Object.entries(details).filter(([k, v]) => allowed.has(k) && v !== ""));
}

/** New Intake: contacts + matter + parties + checklist + ledger + timeline, in one transaction. */
export async function createIntake(raw: IntakeInput): Promise<ActionResult<{ id: string }>> {
  try {
    const me = await requireStaff();
    const input = intakeInput.parse(raw);
    const settings = await getSettings();
    const m = input.matter;
    const cfg = areaConfig(m.practiceArea);
    const side = cfg.sides.some((s) => s.value === m.side) ? m.side : cfg.sides[0].value;
    const stages = stagesFor(m.practiceArea, side);
    const stage = m.stage && stages.some((s) => s.key === m.stage) ? m.stage : stages[0].key;

    const matterId = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${input.submissionId}, 0))`);
      const submitted = await tx.query.intakeSubmissions.findFirst({ where: eq(intakeSubmissions.id, input.submissionId) });
      if (submitted) {
        if (!submitted.matterId) throw new Error("submission_deleted");
        return submitted.matterId;
      }
      const draft = await tx.query.intakeDrafts.findFirst({ where: eq(intakeDrafts.id, input.submissionId) });
      if (draft ? draft.version !== input.draftVersion || draft.status !== "draft" : input.draftVersion !== 0) throw new Error("draft_conflict");
      if (!cfg.types.some((t) => t.value === m.matterType)) throw new Error("invalid_input");
      for (const p of input.otherParties) {
        if (p.contactId && !(await tx.query.contacts.findFirst({ where: eq(contacts.id, p.contactId) }))) throw new Error("not_found");
      }
      // 1. Client
      let clientId = input.client.contactId;
      let clientName = "";
      const partyNames: PartyName[] = [];
      if (clientId) {
        const c = await tx.query.contacts.findFirst({ where: eq(contacts.id, clientId) });
        if (!c) throw new Error("Client not found");
        clientName = c.displayName;
        partyNames.push({ role: "client", name: personName(c) });
      } else {
        if (!input.client.contact) throw new Error("client_required");
        const cv = contactValues(contactInput.parse(input.client.contact));
        if (!cv.firstName && !cv.lastName && !cv.orgName) throw new Error("name_required");
        const [c] = await tx
          .insert(contacts)
          .values({ ...cv, createdBy: me.id })
          .returning();
        clientId = c.id;
        clientName = c.displayName;
        partyNames.push({ role: "client", name: personName(c) });
      }

      // 2. Matter
      const number = await nextMatterNumber(tx, m.openedOn);
      const [matter] = await tx
        .insert(matters)
        .values({
          number,
          displayName: buildDisplayName(clientName, m.practiceArea, m.matterType, side),
          caption: m.caption,
          practiceArea: m.practiceArea,
          matterType: m.matterType,
          side,
          stage,
          status: m.status,
          assigneeId: m.assigneeId ?? me.id,
          supervisingAttorney: m.supervisingAttorney || settings.defaultSupervisingAttorney,
          openedOn: m.openedOn ?? todayISO(),
          courthouse: m.courthouse,
          caseNumber: m.caseNumber,
          department: m.department,
          judge: m.judge,
          feeType: m.feeType,
          flatFeeCents: m.flatFeeCents,
          details: cleanDetails(m.practiceArea, m.details),
          summary: m.summary,
          driveStatus: "none",
          createdBy: me.id,
        })
        .returning();

      // 3. Parties
      await tx.insert(matterParties).values({ matterId: matter.id, contactId: clientId, role: "client", isPrimary: true });
      for (const p of input.otherParties) {
        let contactId = p.contactId;
        if (!contactId && p.contact) {
          const cv = contactValues(contactInput.parse(p.contact));
          if (!cv.firstName && !cv.lastName && !cv.orgName) continue;
          const [c] = await tx
            .insert(contacts)
            .values({ ...cv, createdBy: me.id })
            .returning();
          contactId = c.id;
          partyNames.push({ role: p.role, name: personName(c) });
        } else if (contactId) {
          const c = await tx.query.contacts.findFirst({ where: eq(contacts.id, contactId) });
          if (c) partyNames.push({ role: p.role, name: personName(c) });
        }
        if (contactId) await tx.insert(matterParties).values({ matterId: matter.id, contactId, role: p.role }).onConflictDoNothing();
      }

      // UD: landlord / tenant names default from the people entered at intake
      if (m.practiceArea === "ud") {
        const derived = udPartyNames(side, partyNames);
        const details = { ...matter.details };
        if (!details.landlord_name && derived.landlord_name) details.landlord_name = derived.landlord_name;
        if (!details.tenant_names && derived.tenant_names) details.tenant_names = derived.tenant_names;
        await tx.update(matters).set({ details }).where(eq(matters.id, matter.id));
      }

      // 4. Checklist from the practice-area template
      if (cfg.checklist.length) {
        await tx.insert(checklistItems).values(cfg.checklist.map((l, i) => ({ matterId: matter.id, label: l.en, labelEs: l.es, position: i })));
      }

      // 5. Fees
      if (m.feeType === "flat" && m.flatFeeCents > 0) {
        await tx
          .insert(ledgerEntries)
          .values({ matterId: matter.id, kind: "charge", description: "Flat fee", amountCents: m.flatFeeCents, entryDate: matter.openedOn, createdBy: me.id });
      }
      if (input.initialPaymentCents > 0) {
        await tx.insert(ledgerEntries).values({
          matterId: matter.id,
          kind: "payment",
          description: "Initial payment",
          amountCents: input.initialPaymentCents,
          entryDate: todayISO(),
          method: input.paymentMethod,
          createdBy: me.id,
        });
      }

      // 6. Timeline
      await logActivity(tx, {
        matterId: matter.id,
        type: "system",
        body: `Matter opened (${number})`,
        messageKey: "matterOpened",
        messageValues: { number },
        authorId: me.id,
      });
      if (input.note) await logActivity(tx, { matterId: matter.id, type: "note", body: input.note, authorId: me.id });
      if (input.initialPaymentCents > 0) {
        await logActivity(tx, {
          matterId: matter.id,
          type: "payment",
          body: `Payment received: ${formatCents(input.initialPaymentCents)}${input.paymentMethod ? ` (${input.paymentMethod})` : ""}`,
          messageKey: "paymentReceived",
          messageValues: { amount: formatCents(input.initialPaymentCents), method: input.paymentMethod },
          authorId: me.id,
        });
      }
      await tx
        .insert(intakeSubmissions)
        .values({ id: input.submissionId, matterId: matter.id, reviewedBy: me.id });
      if (draft)
        await tx
          .update(intakeDrafts)
          .set({ status: "submitted", version: draft.version + 1 })
          .where(eq(intakeDrafts.id, draft.id));
      if (input.createDriveFolder) await enqueueFolder(tx, matter.id);
      return matter.id;
    });

    revalidateAll();
    return { ok: true, data: { id: matterId } };
  } catch (e) {
    return fail(e);
  }
}

export async function updateMatter(id: string, raw: z.input<typeof matterCoreInput>): Promise<ActionResult> {
  try {
    const me = await requireStaff();
    const m = matterCoreInput.parse(raw);
    const current = await db.query.matters.findFirst({ where: eq(matters.id, id) });
    if (!current) return { ok: false, error: "not_found" };
    const cfg = areaConfig(m.practiceArea);
    const side = cfg.sides.some((s) => s.value === m.side) ? m.side : cfg.sides[0].value;
    const stages = stagesFor(m.practiceArea, side);
    const stage = stages.some((s) => s.key === (m.stage ?? current.stage)) ? (m.stage ?? current.stage) : stages[0].key;

    // Keep the display name in sync with the primary client + type + side
    const client = await db
      .select({ name: contacts.displayName })
      .from(matterParties)
      .innerJoin(contacts, eq(contacts.id, matterParties.contactId))
      .where(and(eq(matterParties.matterId, id), eq(matterParties.role, "client")))
      .orderBy(sql`${matterParties.isPrimary} desc`)
      .limit(1);
    const displayName = buildDisplayName(client[0]?.name ?? current.displayName.split(" — ")[0], m.practiceArea, m.matterType, side);

    await db
      .update(matters)
      .set({
        displayName,
        caption: m.caption,
        practiceArea: m.practiceArea,
        matterType: m.matterType,
        side,
        stage,
        status: m.status,
        assigneeId: m.assigneeId,
        supervisingAttorney: m.supervisingAttorney,
        openedOn: m.openedOn ?? current.openedOn,
        courthouse: m.courthouse,
        caseNumber: m.caseNumber,
        department: m.department,
        judge: m.judge,
        feeType: m.feeType,
        flatFeeCents: m.flatFeeCents,
        details: cleanDetails(m.practiceArea, m.details),
        summary: m.summary,
        closedOn: m.status === "closed" ? (current.closedOn ?? todayISO()) : null,
      })
      .where(eq(matters.id, id));

    if (current.caseNumber !== m.caseNumber) {
      await logActivity(db, {
        matterId: id,
        type: "system",
        body: `Case number: ${current.caseNumber} → ${m.caseNumber}`,
        messageKey: "caseNumberChanged",
        messageValues: { from: current.caseNumber || "—", to: m.caseNumber || "—" },
        authorId: me.id,
      });
    }
    if (current.status !== m.status) {
      await logActivity(db, {
        matterId: id,
        type: "system",
        body: `Status: ${current.status} → ${m.status}`,
        messageKey: "statusChanged",
        messageValues: { from: current.status, to: m.status },
        authorId: me.id,
      });
    }
    if (current.stage !== stage) {
      await logActivity(db, {
        matterId: id,
        type: "stage_change",
        body: `Stage: ${current.stage} → ${stage}`,
        messageKey: "stageChanged",
        messageValues: { fromArea: current.practiceArea, fromSide: current.side, area: m.practiceArea, side, from: current.stage, to: stage },
        authorId: me.id,
      });
    }
    const staffName = async (sid: string | null | undefined) => (sid ? ((await db.query.staff.findFirst({ where: eq(staff.id, sid) }))?.name ?? "") : "");
    const fieldChanges = diffMatter(
      { ...current, assignee: await staffName(current.assigneeId) },
      {
        practiceArea: m.practiceArea,
        matterType: m.matterType,
        side,
        caption: m.caption,
        assignee: current.assigneeId === m.assigneeId ? await staffName(current.assigneeId) : await staffName(m.assigneeId),
        supervisingAttorney: m.supervisingAttorney,
        openedOn: m.openedOn ?? current.openedOn,
        courthouse: m.courthouse,
        department: m.department,
        judge: m.judge,
        feeType: m.feeType,
        flatFeeCents: m.flatFeeCents,
        summary: m.summary,
        details: cleanDetails(m.practiceArea, m.details),
      },
      m.practiceArea,
      current.practiceArea,
    );
    if (fieldChanges.length) {
      await logActivity(db, {
        matterId: id,
        type: "change",
        body: fieldChanges.map((c) => `${c.f}: ${c.from || "—"} → ${c.to || "—"}`).join("\n"),
        messageKey: "fieldsChanged",
        messageValues: { area: m.practiceArea, changes: JSON.stringify(fieldChanges) },
        authorId: me.id,
      });
    }

    // Calendar titles include the case number / name — resync if those changed
    if (current.caseNumber !== m.caseNumber || current.displayName !== displayName) {
      const evs = await db.select({ id: events.id }).from(events).where(eq(events.matterId, id));
      if (evs.length) {
        await db.update(events).set({ syncStatus: "pending" }).where(eq(events.matterId, id));
        after(async () => {
          for (const e of evs) await syncEvent(e.id);
        });
      }
    }
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function setMatterStage(id: string, stage: string): Promise<ActionResult> {
  try {
    const me = await requireStaff();
    const current = await db.query.matters.findFirst({ where: eq(matters.id, id) });
    if (!current) return { ok: false, error: "not_found" };
    const stages = stagesFor(current.practiceArea, current.side);
    if (!stages.some((s) => s.key === stage)) return { ok: false, error: "invalid_stage" };
    if (current.stage === stage) return { ok: true };
    const final = isFinalStage(current.practiceArea, current.side, stage);
    const status = final
      ? "closed"
      : current.status === "closed"
        ? "active"
        : current.status === "intake" && stage !== stages[0].key
          ? "active"
          : current.status;
    await db
      .update(matters)
      .set({ stage, status, closedOn: status === "closed" ? todayISO() : null })
      .where(eq(matters.id, id));
    await logActivity(db, {
      matterId: id,
      type: "stage_change",
      body: `Stage: ${stageLabel(current.practiceArea, current.side, current.stage, "en")} → ${stageLabel(current.practiceArea, current.side, stage, "en")}`,
      messageKey: "stageChanged",
      messageValues: { area: current.practiceArea, side: current.side, from: current.stage, to: stage },
      authorId: me.id,
    });
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function setMatterStatus(id: string, status: "intake" | "active" | "closed"): Promise<ActionResult> {
  try {
    const me = await requireStaff();
    const current = await db.query.matters.findFirst({ where: eq(matters.id, id) });
    if (!current) return { ok: false, error: "not_found" };
    await db
      .update(matters)
      .set({ status, closedOn: status === "closed" ? todayISO() : null })
      .where(eq(matters.id, id));
    await logActivity(db, {
      matterId: id,
      type: "system",
      body: `Status: ${current.status} → ${status}`,
      messageKey: "statusChanged",
      messageValues: { from: current.status, to: status },
      authorId: me.id,
    });
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function setMatterAssignee(id: string, assigneeId: string | null): Promise<ActionResult> {
  try {
    const me = await requireStaff();
    const current = await db.query.matters.findFirst({ where: eq(matters.id, id) });
    if (!current) return { ok: false, error: "not_found" };
    if (assigneeId !== null && !(await db.query.staff.findFirst({ where: and(eq(staff.id, assigneeId), eq(staff.active, true)) }))) {
      return { ok: false, error: "invalid_input" };
    }
    await db.update(matters).set({ assigneeId }).where(eq(matters.id, id));
    await logActivity(db, {
      matterId: id,
      type: "system",
      body: assigneeId ? "Assignee changed" : "Assignee removed",
      messageKey: assigneeId ? "assigneeChanged" : "assigneeRemoved",
      authorId: me.id,
    });
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function archiveMatter(id: string, archived: boolean): Promise<ActionResult> {
  try {
    const me = await requireStaff();
    await db
      .update(matters)
      .set({ archivedAt: archived ? sql`now()` : null })
      .where(eq(matters.id, id));
    await logActivity(db, {
      matterId: id,
      type: "system",
      body: archived ? "Matter archived" : "Matter restored",
      messageKey: archived ? "archived" : "restored",
      authorId: me.id,
    });
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** Admin-only hard delete. Calendar events are removed from Google first. */
export async function deleteMatter(id: string): Promise<ActionResult> {
  try {
    await requireAdmin();
    const evs = await db.select({ id: events.id }).from(events).where(eq(events.matterId, id));
    await db
      .update(events)
      .set({ deletedAt: sql`now()` })
      .where(eq(events.matterId, id));
    for (const e of evs) await syncEvent(e.id);
    await db.delete(matters).where(eq(matters.id, id));
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function addMatterParty(matterId: string, raw: z.input<typeof partyInput>): Promise<ActionResult> {
  try {
    const me = await requireStaff();
    const p = partyInput.parse(raw);
    let contactId = p.contactId;
    if (!contactId && p.contact) {
      const cv = contactValues(contactInput.parse(p.contact));
      if (!cv.firstName && !cv.lastName && !cv.orgName) return { ok: false, error: "name_required" };
      const [c] = await db
        .insert(contacts)
        .values({ ...cv, createdBy: me.id })
        .returning({ id: contacts.id });
      contactId = c.id;
    }
    if (!contactId) return { ok: false, error: "name_required" };
    await db.insert(matterParties).values({ matterId, contactId, role: p.role }).onConflictDoNothing();
    const c = await db.query.contacts.findFirst({ where: eq(contacts.id, contactId) });
    await logActivity(db, {
      matterId,
      type: "system",
      body: `Added ${c?.displayName ?? "contact"} as ${optionLabel(PARTY_ROLES, p.role, "en")}`,
      messageKey: "partyAdded",
      messageValues: { name: c?.displayName ?? "", role: p.role },
      authorId: me.id,
    });
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function removeMatterParty(partyId: string): Promise<ActionResult> {
  try {
    const me = await requireStaff();
    const party = await db.query.matterParties.findFirst({ where: eq(matterParties.id, partyId) });
    if (!party) return { ok: true };
    if (party.role === "client") {
      const clients = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from matter_parties where matter_id = ${party.matterId} and role = 'client'`,
      );
      if (Number(clients[0]?.n) <= 1) return { ok: false, error: "last_client" };
    }
    await db.delete(matterParties).where(eq(matterParties.id, partyId));
    await logActivity(db, {
      matterId: party.matterId,
      type: "system",
      body: `Removed a ${optionLabel(PARTY_ROLES, party.role, "en").toLowerCase()} from the matter`,
      messageKey: "partyRemoved",
      messageValues: { role: party.role },
      authorId: me.id,
    });
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function retryDriveFolder(matterId: string): Promise<ActionResult> {
  try {
    await requireStaff();
    const bindings = await db.select().from(matterFolders).where(eq(matterFolders.matterId, matterId));
    if (!bindings.length) await db.transaction((tx) => enqueueFolder(tx, matterId));
    else for (const b of bindings) await discoverFolder(b.id);
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function toggleChecklistItem(itemId: string, done: boolean): Promise<ActionResult> {
  try {
    const me = await requireStaff();
    await db
      .update(checklistItems)
      .set(done ? { doneAt: sql`now()`, doneBy: me.id } : { doneAt: null, doneBy: null })
      .where(eq(checklistItems.id, itemId));
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function addChecklistItem(matterId: string, label: string): Promise<ActionResult> {
  try {
    await requireStaff();
    const text = label.trim().slice(0, 300);
    if (!text) return { ok: false, error: "required" };
    const [row] = await db
      .select({ pos: max(checklistItems.position) })
      .from(checklistItems)
      .where(eq(checklistItems.matterId, matterId));
    await db.insert(checklistItems).values({ matterId, label: text, labelEs: text, position: (row?.pos ?? -1) + 1 });
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteChecklistItem(itemId: string): Promise<ActionResult> {
  try {
    await requireStaff();
    await db.delete(checklistItems).where(eq(checklistItems.id, itemId));
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** Pin a short note to the top of the matter (empty string unpins). */
export async function setPinnedNote(id: string, note: string): Promise<ActionResult> {
  try {
    await requireStaff();
    const matterId = z.string().uuid().parse(id);
    const text = z.string().max(20000).parse(note ?? "").trim();
    const rows = await db
      .update(matters)
      .set({ pinnedNote: text, workflowVersion: sql`${matters.workflowVersion} + 1` })
      .where(eq(matters.id, matterId))
      .returning({ id: matters.id });
    if (!rows.length) return { ok: false, error: "not_found" };
    revalidateAll();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}
