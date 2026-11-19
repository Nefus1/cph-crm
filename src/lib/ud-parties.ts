/** Landlord / tenant names for Unlawful Detainer matters, derived from the people on the matter. */
export interface PartyName {
  role: string;
  name: string;
}

const LANDLORD_SIDE = new Set(["landlord"]);
const TENANT_SIDE = new Set(["tenant"]);
const OURS = new Set(["client", "co_client"]);

const join = (names: string[]) => [...new Set(names.map((n) => n.trim()).filter(Boolean))].join(", ");

/**
 * When we represent the landlord (plaintiff), our clients are the landlord and
 * opposing parties / tenants are the tenants — and the reverse for defendants.
 * Explicit landlord/tenant roles always count for their own side.
 */
export function udPartyNames(side: string, parties: PartyName[]): { landlord_name: string; tenant_names: string } {
  const plaintiff = side !== "defendant";
  const landlords = parties.filter((p) => LANDLORD_SIDE.has(p.role) || (plaintiff ? OURS.has(p.role) : p.role === "opposing_party"));
  const tenants = parties.filter((p) => TENANT_SIDE.has(p.role) || (plaintiff ? p.role === "opposing_party" : OURS.has(p.role)));
  return { landlord_name: join(landlords.map((p) => p.name)), tenant_names: join(tenants.map((p) => p.name)) };
}

/** "First Middle Last" for people, the organization name otherwise. */
export function personName(c: { firstName?: string | null; middleName?: string | null; lastName?: string | null; orgName?: string | null; displayName: string }) {
  const n = [c.firstName, c.middleName, c.lastName].filter(Boolean).join(" ").trim();
  return n || c.orgName || c.displayName;
}
