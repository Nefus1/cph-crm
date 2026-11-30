"use server";
import { requireStaff } from "@/lib/auth";
import { searchEverything, type SearchHit } from "@/server/queries/search";

export async function globalSearch(q: string): Promise<SearchHit[]> {
  await requireStaff();
  return searchEverything(String(q ?? "").slice(0, 100));
}
