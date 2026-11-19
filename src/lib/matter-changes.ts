import { areaConfig, optionLabel, PRACTICE_AREA_CONFIG, t as tl, type Locale, type PracticeArea } from "@/config/practice-areas";
import { formatDate } from "@/lib/dates";
import { formatCents, parseMoneyToCents } from "@/lib/money";

/**
 * One field edit recorded in the activity log. `f` is either a core matter
 * column (`caption`, `judge`, …) or `d:<key>` for a practice-area detail field.
 * Values are stored raw (option keys, ISO dates, cents) and labelled at render
 * time so the log reads correctly in either language.
 */
export interface FieldChange {
  f: string;
  from: string;
  to: string;
}

export const CORE_CHANGE_FIELDS = [
  "practiceArea",
  "matterType",
  "side",
  "caption",
  "assignee",
  "supervisingAttorney",
  "openedOn",
  "courthouse",
  "department",
  "judge",
  "feeType",
  "flatFeeCents",
  "summary",
] as const;
export type CoreChangeField = (typeof CORE_CHANGE_FIELDS)[number];

type Snapshot = Partial<Record<CoreChangeField, string | number | null>> & { details?: Record<string, string> | null };

const norm = (v: unknown) => (v === null || v === undefined ? "" : String(v)).trim();

/** Compare two matter snapshots and list what changed (core fields first, then detail fields in config order). */
export function diffMatter(before: Snapshot, after: Snapshot, area: string, previousArea = area): FieldChange[] {
  const out: FieldChange[] = [];
  for (const f of CORE_CHANGE_FIELDS) {
    if (!(f in after)) continue;
    const from = norm(before[f]);
    const to = norm(after[f]);
    if (from !== to) out.push({ f, from, to });
  }
  const keys = [...new Set([...areaConfig(area).fields.map((x) => x.key), ...areaConfig(previousArea).fields.map((x) => x.key)])];
  const b = before.details ?? {};
  const a = after.details ?? {};
  for (const k of keys) {
    const from = norm(b[k]);
    const to = norm(a[k]);
    if (from !== to) out.push({ f: `d:${k}`, from, to });
  }
  return out;
}

export function parseChanges(raw: unknown): FieldChange[] {
  if (typeof raw !== "string") return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((c) => c && typeof c.f === "string").map((c) => ({ f: c.f, from: norm(c.from), to: norm(c.to) })) : [];
  } catch {
    return [];
  }
}

const SUMMARY_MAX = 80;
const clip = (s: string) => (s.length > SUMMARY_MAX ? `${s.slice(0, SUMMARY_MAX - 1)}…` : s);

/**
 * Human-readable label + before/after values. `coreLabel` supplies translated
 * names for core fields; `feeTypeLabel` translates flat/hourly/none.
 */
export function describeChange(
  c: FieldChange,
  area: string,
  locale: Locale,
  coreLabel: (f: CoreChangeField) => string,
  feeTypeLabel: (v: string) => string,
): { label: string; from: string; to: string } {
  const cfg = areaConfig(area);
  const fmt = (fn: (v: string) => string) => ({ from: c.from ? fn(c.from) : "", to: c.to ? fn(c.to) : "" });
  if (c.f.startsWith("d:")) {
    const key = c.f.slice(2);
    const field = cfg.fields.find((x) => x.key === key) ?? Object.values(PRACTICE_AREA_CONFIG).flatMap((x) => x.fields).find((x) => x.key === key);
    if (!field) return { label: key, ...fmt((v) => v) };
    const value =
      field.type === "select"
        ? (v: string) => optionLabel(field.options, v, locale)
        : field.type === "date"
          ? (v: string) => formatDate(v, locale)
          : field.type === "money"
            ? (v: string) => formatCents(parseMoneyToCents(v) ?? 0, locale)
            : clip;
    return { label: tl(field.label, locale), ...fmt(value) };
  }
  const f = c.f as CoreChangeField;
  const value: (v: string) => string =
    f === "practiceArea"
      ? (v) => (v in PRACTICE_AREA_CONFIG ? tl(PRACTICE_AREA_CONFIG[v as PracticeArea].label, locale) : v)
      : f === "matterType"
        ? (v) => optionLabel(cfg.types, v, locale)
        : f === "side"
          ? (v) => (v === "na" ? "" : optionLabel(cfg.sides, v, locale))
          : f === "openedOn"
            ? (v) => formatDate(v, locale)
            : f === "flatFeeCents"
              ? (v) => formatCents(Number(v) || 0, locale)
              : f === "feeType"
                ? feeTypeLabel
                : clip;
  return { label: coreLabel(f), ...fmt(value) };
}
