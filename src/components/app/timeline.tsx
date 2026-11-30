"use client";
import Link from "next/link";
import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { CheckSquare, Pin, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox, Textarea } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/card";
import { addActivity, deleteActivity } from "@/server/actions/work";
import { setPinnedNote } from "@/server/actions/matters";
import { describeChange, parseChanges, type CoreChangeField } from "@/lib/matter-changes";
import { formatDate, formatDateTime } from "@/lib/dates";
import { cn } from "@/lib/utils";
import { stageLabel, optionLabel, PARTY_ROLES } from "@/config/practice-areas";
import { ACTIVITY_TYPES, ActivityIcon } from "./activity-icon";
import { useAppData } from "./app-data";
import { useQuickActions } from "./quick-actions";
import { MANUAL_TYPES, TIMELINE_FILTERS, matchesFilter, type TimelineFilter } from "@/lib/activity-types";


export interface TimelineEntry {
  id: string;
  type: string;
  body: string;
  messageKey?: string | null;
  messageValues?: Record<string, string | number> | null;
  occurredAt: Date | string;
  authorId: string | null;
  authorName: string | null;
  matterId?: string | null;
  matterName?: string | null;
}

export function TimelineComposer({ matterId, contactId, compact }: { matterId?: string; contactId?: string; compact?: boolean }) {
  const t = useTranslations("timeline");
  const [type, setType] = useState<(typeof ACTIVITY_TYPES)[number]>("note");
  const [body, setBody] = useState("");
  const [pin, setPin] = useState(false);
  const [pending, start] = useTransition();

  function save() {
    if (!body.trim()) return;
    start(async () => {
      const r = await addActivity({ type, body, matterId: matterId ?? null, contactId: contactId ?? null });
      if (r.ok && pin && matterId) {
        const p = await setPinnedNote(matterId, body);
        if (!p.ok) toast.error(p.error);
      }
      if (r.ok) {
        setBody("");
        setPin(false);
        toast.success(t("logged"));
      } else toast.error(r.error);
    });
  }

  return (
    <div className="rounded-card border border-border bg-surface shadow-card focus-within:border-ring/50">
      <div className="flex flex-wrap gap-1 border-b border-border px-2 py-1.5">
        {ACTIVITY_TYPES.map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setType(k)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors",
              type === k ? "bg-primary-soft text-primary-soft-foreground" : "text-muted hover:bg-surface-2 hover:text-foreground",
            )}
          >
            <ActivityIcon type={k} className="size-3.5" />
            {t(`type.${k}`)}
          </button>
        ))}
      </div>
      <Textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
        }}
        placeholder={t(`placeholder.${type}`)}
        rows={compact ? 2 : 3}
        aria-label={t("what")}
        className="rounded-none border-0 shadow-none focus:ring-0"
      />
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5">
        {matterId ? (
          <label className="flex items-center gap-2 text-xs text-muted">
            <Checkbox checked={pin} onChange={(e) => setPin(e.target.checked)} />
            {t("pinOption")}
          </label>
        ) : (
          <span className="text-[11px] text-subtle">{t("shortcut")}</span>
        )}
        <Button size="sm" variant="primary" onClick={save} disabled={pending || !body.trim()}>
          {t("save")}
        </Button>
      </div>
    </div>
  );
}

export function TimelineList({
  entries: allEntries,
  showMatter,
  filterable,
  limit,
  compact,
  matterId,
}: {
  entries: TimelineEntry[];
  showMatter?: boolean;
  filterable?: boolean;
  limit?: number;
  compact?: boolean;
  /** Enables "Pin to top" and "Make a task" on entries. */
  matterId?: string;
}) {
  const t = useTranslations("timeline");
  const ti = useTranslations("intake");
  const { locale, me } = useAppData();
  const quick = useQuickActions();
  const ts = useTranslations("systemEvents");
  const tm = useTranslations("matters");
  const te = useTranslations("events");
  const tb = useTranslations("billing");
  const [filter, setFilter] = useState<TimelineFilter>("all");
  const [, start] = useTransition();
  if (!allEntries.length) return <EmptyState title={t("empty")} description={t("emptyHint")} className={compact ? "py-6" : undefined} />;

  const filtered = allEntries.filter((e) => matchesFilter(e.type, filter));
  const entries = limit ? filtered.slice(0, limit) : filtered;
  const days = entries.map((e) => new Date(e.occurredAt).toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }));
  const filters = filterable ? (
    <div className="mb-3 flex flex-wrap gap-1.5" role="group" aria-label={t("filterLabel")}>
      {TIMELINE_FILTERS.map((f) => (
        <button
          key={f}
          type="button"
          aria-pressed={filter === f}
          onClick={() => setFilter(f)}
          className={cn(
            "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
            filter === f ? "bg-foreground text-background" : "text-muted ring-1 ring-border hover:text-foreground",
          )}
        >
          {t(`filter.${f}`)}
        </button>
      ))}
    </div>
  ) : null;
  return (
    <div>
      {filters}
      {!entries.length ? <p className="py-4 text-center text-sm text-muted">{t("noMatches")}</p> : null}
    <ol className="relative">
      {entries.map((e, idx) => {
        const values = { ...e.messageValues };
        if (e.messageKey === "stageChanged") {
          values.from = stageLabel(String(values.fromArea ?? values.area), String(values.fromSide ?? values.side), String(values.from), locale);
          values.to = stageLabel(String(values.area), String(values.side), String(values.to), locale);
        }
        if (e.messageKey === "statusChanged")
          for (const k of ["from", "to"]) {
            const key = `status.${values[k]}`;
            if (tm.has(key as never)) values[k] = tm(key as never);
          }
        if (e.messageKey === "partyAdded" || e.messageKey === "partyRemoved") values.role = optionLabel(PARTY_ROLES, String(values.role), locale);
        if (e.messageKey === "eventAdded") {
          const key = `kind.${values.kind}`;
          if (te.has(key as never)) values.kind = te(key as never);
        }
        if (e.messageKey === "eventStatus") {
          const key = `status.${values.status}`;
          if (te.has(key as never)) values.status = te(key as never);
        }
        if (e.messageKey === "ledgerAdded" || e.messageKey === "ledgerDeleted") {
          const key = `kind.${values.kind}`;
          if (tb.has(key as never)) values.kind = tb(key as never);
        }
        if (values.method) {
          const key = `methods.${String(values.method).replace(" ", "_").toLowerCase()}`;
          if (tb.has(key as never)) values.method = tb(key as never);
        }
        const changes =
          e.messageKey === "fieldsChanged"
            ? parseChanges(values.changes).map((c) =>
                describeChange(
                  c,
                  String(values.area ?? ""),
                  locale,
                  (f: CoreChangeField) => t(`field.${f}`),
                  (v) => (ti.has(`fee.${v}` as never) ? ti(`fee.${v}` as never) : v),
                ),
              )
            : null;
        const body = changes ? "" : e.messageKey && ts.has(e.messageKey as never) ? ts(e.messageKey as never, values as never) : e.body;
        const d = new Date(e.occurredAt);
        const header = !compact && (idx === 0 || days[idx] !== days[idx - 1]) ? days[idx] : null;
        const system = !MANUAL_TYPES.has(e.type);
        const canDelete = !system && (me.role === "admin" || e.authorId === me.id);
        const entryMatter = e.matterId ?? matterId;
        return (
          <li key={e.id}>
            {header ? (
              <div className="sticky top-14 z-10 bg-background/90 py-2 text-xs font-semibold text-muted backdrop-blur">
                {formatDate(header, locale, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}
              </div>
            ) : null}
            <div className="group relative flex gap-3 pb-4 pl-1">
              <div
                className={cn(
                  "relative z-[1] mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full ring-4 ring-background",
                  system ? "bg-surface-2 text-subtle" : "bg-primary-soft text-primary-soft-foreground",
                )}
              >
                <ActivityIcon type={e.type} className="size-3.5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
                  {!system ? <span className="font-medium text-foreground">{t(`type.${e.type as "note"}`)}</span> : null}
                  {e.type === "change" ? <span className="font-medium text-foreground">{t("changeLabel")}</span> : null}
                  <span>{e.authorName ?? t("system")}</span>
                  <span>·</span>
                  <span>{formatDateTime(d, locale)}</span>
                  {showMatter && e.matterId && e.matterName ? (
                    <>
                      <span>·</span>
                      <Link href={`/matters/${e.matterId}?tab=timeline`} className="truncate hover:text-foreground">
                        {e.matterName}
                      </Link>
                    </>
                  ) : null}
                </div>
                {changes ? (
                  <ul className="mt-1 space-y-0.5 text-sm leading-relaxed text-muted">
                    {changes.map((c, i) => (
                      <li key={i} className="break-words">
                        {c.label}: {c.from ? <s>{c.from}</s> : <span>—</span>} → <span className="font-medium text-foreground">{c.to || "—"}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={cn("mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed", system && "text-muted", compact && "line-clamp-4")}>{body}</p>
                )}
                {!system && matterId && entryMatter ? (
                  <div className="mt-1 flex gap-3 text-xs opacity-100 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100">
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 text-muted hover:text-foreground"
                      onClick={() =>
                        quick.open({
                          kind: "task",
                          initial: { matterId: entryMatter, title: e.body.split("\n")[0].slice(0, 120), notes: e.body },
                          lockMatter: true,
                        })
                      }
                    >
                      <CheckSquare className="size-3" /> {t("makeTask")}
                    </button>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 text-muted hover:text-foreground"
                      onClick={() =>
                        start(async () => {
                          const r = await setPinnedNote(entryMatter, e.body);
                          if (r.ok) toast.success(t("pinnedToast"));
                          else toast.error(r.error);
                        })
                      }
                    >
                      <Pin className="size-3" /> {t("pin")}
                    </button>
                  </div>
                ) : null}
              </div>
              {canDelete ? (
                <button
                  className="h-fit rounded p-1 text-subtle opacity-0 hover:text-danger group-hover:opacity-100"
                  aria-label={t("delete")}
                  onClick={() =>
                    confirm(t("deleteConfirm")) &&
                    start(async () => {
                      const r = await deleteActivity(e.id);
                      if (!r.ok) toast.error(r.error);
                    })
                  }
                >
                  <Trash2 className="size-3.5" />
                </button>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
    </div>
  );
}
