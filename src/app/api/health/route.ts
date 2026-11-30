import { NextResponse, type NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { staff } from "@/db/schema";
import { withTimeout } from "@/lib/with-timeout";
import { getCurrentStaff } from "@/lib/auth";
import { isHealthKey } from "@/lib/health-key";
import { listActiveStaff } from "@/server/queries/staff";
import { matterOptions } from "@/server/queries/matters";
import { getSettings } from "@/server/queries/settings";
import { dashboard } from "@/server/queries/work";

export const dynamic = "force-dynamic";

/** Describes a connection string without revealing the password. */
function describeUrl(name: string) {
  const raw = process.env[name];
  if (!raw) return { set: false };
  try {
    const u = new URL(raw);
    return {
      set: true,
      host: u.hostname,
      port: u.port || "5432",
      user: decodeURIComponent(u.username),
      hasPasswordPlaceholder: raw.includes("[YOUR-PASSWORD]") || raw.includes("YOUR-PASSWORD"),
      looksLikeDirectHost: /^db\..+\.supabase\.co$/.test(u.hostname),
    };
  } catch {
    return { set: true, parseable: false, hint: "Not a valid URL. Special characters in the password (@ # / ? %) break it — reset the password to letters and numbers." };
  }
}

/**
 * The detailed report exposes the database host/user, raw errors and other sessions' SQL,
 * so it needs the secret key or a signed-in admin. The key is the way in when the database
 * is down and nobody can sign in.
 */
async function mayViewDiagnostics(request: NextRequest) {
  if (isHealthKey(request.headers.get("x-health-key") ?? request.nextUrl.searchParams.get("key"))) return true;
  try {
    const me = await withTimeout(getCurrentStaff(), 8000, "timed out");
    return me?.role === "admin";
  } catch {
    return false;
  }
}

/**
 * GET /api/health                → { ok: true } (the site is up) — public
 * GET /api/health?db=1[&page=1]  → also tests the database and Supabase Auth, with plain-English hints.
 *                                  Admins only, or with HEALTH_CHECK_SECRET as `?key=` / `x-health-key`.
 */
export async function GET(request: NextRequest) {
  if (request.nextUrl.searchParams.get("db") !== "1") return NextResponse.json({ ok: true });
  if (!(await mayViewDiagnostics(request)))
    return NextResponse.json(
      { ok: false, error: "Diagnostics are limited to administrators. Sign in as an admin, or add ?key=<HEALTH_CHECK_SECRET>." },
      { status: 401, headers: { "cache-control": "no-store" } },
    );

  const report: Record<string, unknown> = { DATABASE_URL: describeUrl("DATABASE_URL") };

  const started = Date.now();
  try {
    await withTimeout(db.execute(sql`select 1`), 8000, "timed out after 8 seconds");
    const tables = await db.execute<{ n: number }>(sql`select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name in ('staff','matters','contacts')`);
    report.database = { ok: true, ms: Date.now() - started, crmTablesFound: Number(tables[0]?.n ?? 0) };
  } catch (err) {
    const e = err as { message?: string; cause?: { message?: string; code?: string } };
    const message = e?.cause?.message || e?.message || String(err);
    let hint = "Copy DIRECT_DATABASE_URL (Session pooler, port 5432) into DATABASE_URL, save, and redeploy.";
    if (/password authentication failed/i.test(message)) hint = "Wrong password inside DATABASE_URL. Use the same password as DIRECT_DATABASE_URL (the build connects with that one).";
    else if (/tenant or user not found/i.test(message)) hint = "The user must be postgres.<project-ref> and the host must match your project's region (copy it from Supabase → Connect → Session pooler).";
    else if (/timed out|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH/i.test(message)) hint = "The host can't be reached. Use the Session pooler host (…pooler.supabase.com, port 5432), not db.<ref>.supabase.co.";
    report.database = { ok: false, ms: Date.now() - started, error: message, hint };
  }

  if ((report.database as { ok: boolean }).ok) {
    // Reading the CRM tables (what sign-in does). A hang here while `select 1` works means
    // another session holds a lock — usually a migration that was cut off mid-transaction.
    const t0 = Date.now();
    try {
      await withTimeout(db.execute(sql`select id from staff where email = ${"health-check"} limit 1`), 6000, "timed out after 6 seconds");
      report.staffTable = { ok: true, ms: Date.now() - t0 };
    } catch (err) {
      const e = err as { message?: string; cause?: { message?: string } };
      report.staffTable = {
        ok: false,
        ms: Date.now() - t0,
        error: e?.cause?.message || e?.message || String(err),
        hint: "The staff table is locked by a stuck database session. In Supabase → SQL Editor run: select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state <> 'idle'; then reload this page.",
      };
    }
    // The exact ORM query sign-in uses.
    const t1 = Date.now();
    try {
      await withTimeout(db.query.staff.findFirst({ where: eq(staff.email, "health-check") }), 6000, "timed out after 6 seconds");
      report.staffLookup = { ok: true, ms: Date.now() - t1 };
    } catch (err) {
      const e = err as { message?: string; cause?: { message?: string } };
      report.staffLookup = { ok: false, ms: Date.now() - t1, error: e?.cause?.message || e?.message || String(err) };
    }
    try {
      const stuck = await withTimeout(
        db.execute<{ pid: number; state: string; seconds: number; query: string }>(sql`
          select pid, state, extract(epoch from now() - coalesce(xact_start, query_start))::int as seconds, left(query, 120) as query
          from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid() and state <> 'idle'
            and coalesce(xact_start, query_start) < now() - interval '5 seconds'
          order by seconds desc limit 10`),
        5000,
        "timed out",
      );
      report.stuckSessions = [...stuck];
    } catch (err) {
      report.stuckSessions = { error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ?page=1 — run the signed-in layout + Today page reads concurrently, like a real page load.
  if (request.nextUrl.searchParams.get("page") === "1" && (report.database as { ok: boolean }).ok) {
    const admin = await db.query.staff.findFirst({ where: eq(staff.role, "admin") }).catch(() => undefined);
    const timed = async (name: string, p: () => Promise<unknown>) => {
      const t = Date.now();
      try {
        await withTimeout(p(), 7000, "timed out after 7 seconds");
        return [name, { ok: true, ms: Date.now() - t }] as const;
      } catch (err) {
        const e = err as { message?: string; cause?: { message?: string } };
        return [name, { ok: false, ms: Date.now() - t, error: e?.cause?.message || e?.message || String(err) }] as const;
      }
    };
    const results = await Promise.all([
      timed("staff", () => listActiveStaff()),
      timed("matterOptions", () => matterOptions()),
      timed("settings", () => getSettings()),
      timed("dashboard", () => dashboard(admin?.id ?? "00000000-0000-0000-0000-000000000000")),
    ]);
    report.pageLoad = Object.fromEntries(results);
    report.pool = { port: describeUrl("DATABASE_URL").port ?? null, maxConnections: !process.env.VERCEL ? 5 : describeUrl("DATABASE_URL").port === "6543" ? 1 : 3 };
  }

  const supaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (supaUrl) {
    try {
      const res = await withTimeout(
        fetch(`${supaUrl.replace(/\/$/, "")}/auth/v1/health`, { headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "" }, cache: "no-store" }),
        5000,
        "timed out after 5 seconds",
      );
      report.supabaseAuth = { ok: res.ok, status: res.status };
    } catch (err) {
      report.supabaseAuth = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  } else report.supabaseAuth = { ok: false, error: "NEXT_PUBLIC_SUPABASE_URL is not set" };

  report.APP_URL = process.env.APP_URL ?? null;
  report.ok =
    (report.database as { ok: boolean }).ok && (report.supabaseAuth as { ok: boolean }).ok && (report.staffTable as { ok?: boolean } | undefined)?.ok !== false &&
    (report.staffLookup as { ok?: boolean } | undefined)?.ok !== false &&
    !Object.values((report.pageLoad as Record<string, { ok: boolean }> | undefined) ?? {}).some((r) => !r.ok);
  return NextResponse.json(report, { headers: { "cache-control": "no-store" } });
}
