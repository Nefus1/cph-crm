import { describe, expect, it } from "vitest";
import { eventInput, ledgerInput, taskInput } from "@/server/schemas";

const event = { matterId: null, kind: "appointment", title: "Meeting", date: "2026-02-28" } as const;
const task = { matterId: "", title: "Follow up" };
const ledgerEntry = {
  matterId: "123e4567-e89b-42d3-a456-426614174000",
  kind: "charge",
  amountCents: 100,
} as const;

const invalidDates = ["2026-02-30", "2026-13-01", "2026-00-10", "2023-02-29", "0000-01-01"];

describe("eventInput", () => {
  it.each(["2026-02-28", "2024-02-29", "0001-01-01", "0004-02-29"])(
    "accepts calendar date %s",
    (date) => {
      expect(eventInput.parse({ ...event, date }).date).toBe(date);
    },
  );

  it.each(invalidDates)("rejects invalid calendar date %s", (date) => {
    const result = eventInput.safeParse({ ...event, date });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({ path: ["date"], message: "Invalid date" }),
    );
  });

  it.each(["00:00", "23:59", "09:05"])("accepts time %s", (time) => {
    expect(eventInput.parse({ ...event, time }).time).toBe(time);
  });

  it.each(["", null, undefined])("normalizes time %j to null", (time) => {
    expect(eventInput.parse({ ...event, time }).time).toBeNull();
  });

  it.each(["24:00", "99:99", "12:60", "9:05", "12:5"])("rejects invalid time %s", (time) => {
    expect(eventInput.safeParse({ ...event, time }).success).toBe(false);
  });
});

describe("taskInput", () => {
  it("trims a valid due date", () => {
    expect(taskInput.parse({ ...task, dueDate: " 2024-02-29 " }).dueDate).toBe("2024-02-29");
  });

  it.each(["", null, undefined])("normalizes due date %j to null", (dueDate) => {
    expect(taskInput.parse({ ...task, dueDate }).dueDate).toBeNull();
  });

  it.each(invalidDates)("rejects invalid due date %s", (dueDate) => {
    expect(taskInput.safeParse({ ...task, dueDate }).success).toBe(false);
  });
});

describe("ledgerInput", () => {
  it("rejects an invalid entry date", () => {
    const result = ledgerInput.safeParse({ ...ledgerEntry, entryDate: "2026-02-30" });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({ path: ["entryDate"], message: "Invalid date" }),
    );
  });
});
