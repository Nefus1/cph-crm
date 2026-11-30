"use client";
import { useTranslations } from "next-intl";
import { Pin, X } from "lucide-react";
import { useAction } from "@/components/app/use-action";
import { setPinnedNote } from "@/server/actions/matters";

export function PinnedNote({ matterId, note }: { matterId: string; note: string }) {
  const t = useTranslations("timeline");
  const { pending, run } = useAction();
  if (!note.trim()) return null;
  return (
    <div className="flex gap-3 rounded-card border border-primary/25 bg-primary-soft px-4 py-3 text-sm">
      <Pin className="mt-0.5 size-4 shrink-0 text-primary-soft-foreground" />
      <div className="min-w-0 flex-1">
        <div className="text-xs font-semibold uppercase tracking-wide text-primary-soft-foreground">{t("pinned")}</div>
        <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-foreground">{note}</p>
      </div>
      <button
        type="button"
        disabled={pending}
        aria-label={t("unpin")}
        title={t("unpin")}
        className="h-fit rounded p-1 text-primary-soft-foreground hover:bg-surface/60"
        onClick={() => run(() => setPinnedNote(matterId, ""), { success: t("unpinned") })}
      >
        <X className="size-4" />
      </button>
    </div>
  );
}
