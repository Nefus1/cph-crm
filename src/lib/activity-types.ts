/** Entry types staff write by hand (and may delete); everything else is logged by the system. */
export const MANUAL_TYPES = new Set(["note", "call", "email", "meeting", "sms"]);
/** Entries that count as contact with the client. */
export const CONTACT_TYPES = new Set(["call", "sms", "email", "meeting"]);
export const TIMELINE_FILTERS = ["all", "notes", "contacts", "changes"] as const;
export type TimelineFilter = (typeof TIMELINE_FILTERS)[number];

export function matchesFilter(type: string, filter: TimelineFilter) {
  if (filter === "all") return true;
  if (filter === "notes") return type === "note";
  if (filter === "contacts") return CONTACT_TYPES.has(type);
  return !MANUAL_TYPES.has(type);
}
