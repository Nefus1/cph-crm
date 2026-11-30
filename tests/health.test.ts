import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const auth = vi.hoisted(() => ({ me: null as null | { role: string } }));
const dbCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/lib/auth", () => ({ getCurrentStaff: async () => auth.me }));
vi.mock("@/db", () => {
  const fail = () => {
    dbCalls.n++;
    return Promise.reject(new Error("db unreachable in test"));
  };
  return { db: { execute: fail, query: { staff: { findFirst: fail } } } };
});

import { GET } from "@/app/api/health/route";
import { isHealthKey } from "@/lib/health-key";

const SECRET = "s3cret-health-key-0123456789";
const get = (url: string, headers: Record<string, string> = {}) => GET(new NextRequest(`https://crm.example${url}`, { headers }));

afterEach(() => {
  auth.me = null;
  dbCalls.n = 0;
  vi.unstubAllEnvs();
});

describe("isHealthKey", () => {
  it("matches only a configured secret of 16+ characters", () => {
    expect(isHealthKey(SECRET, SECRET)).toBe(true);
    expect(isHealthKey("wrong", SECRET)).toBe(false);
    expect(isHealthKey("", "")).toBe(false);
    expect(isHealthKey("short", "short")).toBe(false);
    expect(isHealthKey(null, SECRET)).toBe(false);
  });
});

describe("/api/health", () => {
  it("plain health check stays public and minimal", async () => {
    const res = await get("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it.each(["/api/health?db=1", "/api/health?db=1&page=1", "/api/health?db=1&key=wrong"])("refuses %s anonymously without touching the database", async (url) => {
    vi.stubEnv("HEALTH_CHECK_SECRET", SECRET);
    const res = await get(url);
    expect(res.status).toBe(401);
    const body = JSON.stringify(await res.json());
    expect(body).not.toMatch(/DATABASE_URL|APP_URL|stuckSessions|host/);
    expect(dbCalls.n).toBe(0);
  });

  it("refuses signed-in staff who aren't admins", async () => {
    auth.me = { role: "staff" };
    expect((await get("/api/health?db=1")).status).toBe(401);
  });

  it("refuses when no secret is configured, even if the key is blank", async () => {
    vi.stubEnv("HEALTH_CHECK_SECRET", "");
    expect((await get("/api/health?db=1&key=")).status).toBe(401);
  });

  it.each([
    ["admin session", () => (auth.me = { role: "admin" }), {}, "/api/health?db=1"],
    ["key in query", () => vi.stubEnv("HEALTH_CHECK_SECRET", SECRET), {}, `/api/health?db=1&key=${SECRET}`],
    ["key in header", () => vi.stubEnv("HEALTH_CHECK_SECRET", SECRET), { "x-health-key": SECRET }, "/api/health?db=1"],
  ])("allows the report with %s", async (_name, setup, headers, url) => {
    setup();
    const res = await get(url, headers as Record<string, string>);
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("database");
  });
});
