import { describe, expect, it } from "vitest";
import { describeChange, diffMatter, parseChanges } from "@/lib/matter-changes";
import { udPartyNames } from "@/lib/ud-parties";

const label = (f: string) => `[${f}]`;
const fee = (v: string) => `fee:${v}`;

describe("diffMatter", () => {
  it("lists only fields that changed, core fields first", () => {
    const changes = diffMatter(
      { judge: "Smith", flatFeeCents: 150000, details: { monthly_rent: "1800", unit: "3" } },
      { judge: "Smith", flatFeeCents: 175000, details: { monthly_rent: "1950", unit: "3", tenant_names: "Ana Ruiz" } },
      "ud",
    );
    expect(changes).toEqual([
      { f: "flatFeeCents", from: "150000", to: "175000" },
      { f: "d:tenant_names", from: "", to: "Ana Ruiz" },
      { f: "d:monthly_rent", from: "1800", to: "1950" },
    ]);
  });
  it("treats null, undefined and blank as the same empty value", () => {
    expect(diffMatter({ judge: null, details: {} }, { judge: "  ", details: { unit: "" } }, "ud")).toEqual([]);
  });
  it("keeps details from the previous practice area when the area changes", () => {
    const changes = diffMatter({ practiceArea: "ud", details: { unit: "3" } }, { practiceArea: "general", details: {} }, "general", "ud");
    expect(changes.map((c) => c.f)).toEqual(["practiceArea", "d:unit"]);
  });
});

describe("describeChange", () => {
  it("labels and formats detail fields by type", () => {
    expect(describeChange({ f: "d:monthly_rent", from: "1800", to: "1950" }, "ud", "en", label, fee)).toEqual({ label: "Monthly rent", from: "$1,800.00", to: "$1,950.00" });
    expect(describeChange({ f: "d:notice_type", from: "", to: "30day" }, "ud", "es", label, fee)).toEqual({ label: "Tipo de aviso", from: "", to: "30 días" });
  });
  it("formats core fields", () => {
    expect(describeChange({ f: "flatFeeCents", from: "0", to: "150000" }, "ud", "en", label, fee)).toEqual({ label: "[flatFeeCents]", from: "$0.00", to: "$1,500.00" });
    expect(describeChange({ f: "feeType", from: "flat", to: "hourly" }, "ud", "en", label, fee).to).toBe("fee:hourly");
    expect(describeChange({ f: "side", from: "plaintiff", to: "defendant" }, "ud", "en", label, fee).to).toBe("Defendant (Tenant)");
  });
  it("shortens long text", () => {
    expect(describeChange({ f: "summary", from: "", to: "x".repeat(200) }, "ud", "en", label, fee).to).toHaveLength(80);
  });
});

describe("parseChanges", () => {
  it("ignores malformed payloads", () => {
    expect(parseChanges("not json")).toEqual([]);
    expect(parseChanges(undefined)).toEqual([]);
    expect(parseChanges(JSON.stringify([{ f: "judge", from: "A", to: "B" }, { nope: 1 }]))).toEqual([{ f: "judge", from: "A", to: "B" }]);
  });
});

describe("udPartyNames", () => {
  const parties = [
    { role: "client", name: "Rosa Díaz" },
    { role: "co_client", name: "Luis Díaz" },
    { role: "opposing_party", name: "Ana Ruiz" },
    { role: "tenant", name: "Carlos Ruiz" },
  ];
  it("plaintiff: our clients are the landlord", () => {
    expect(udPartyNames("plaintiff", parties)).toEqual({ landlord_name: "Rosa Díaz, Luis Díaz", tenant_names: "Ana Ruiz, Carlos Ruiz" });
  });
  it("defendant: our clients are the tenants", () => {
    expect(udPartyNames("defendant", [{ role: "client", name: "Ana Ruiz" }, { role: "opposing_party", name: "Acme Properties LLC" }])).toEqual({
      landlord_name: "Acme Properties LLC",
      tenant_names: "Ana Ruiz",
    });
  });
});

describe("timeline filters", () => {
  it("groups entry types", async () => {
    const { matchesFilter } = await import("@/lib/activity-types");
    expect(["note", "call", "sms", "change", "stage_change"].filter((x) => matchesFilter(x, "notes"))).toEqual(["note"]);
    expect(["note", "call", "sms", "change", "stage_change"].filter((x) => matchesFilter(x, "contacts"))).toEqual(["call", "sms"]);
    expect(["note", "call", "sms", "change", "stage_change"].filter((x) => matchesFilter(x, "changes"))).toEqual(["change", "stage_change"]);
  });
});
