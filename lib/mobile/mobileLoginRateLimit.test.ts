import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const LOCAL_SUPABASE_URL = "http://127.0.0.1:54321";
const LOCAL_SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const DB_CONTAINER = "supabase_db_scaramuzzo-manager";
const MIGRATION =
  "supabase/migrations/20261129134500_mobile_login_rate_limit_store.sql";

process.env.NEXT_PUBLIC_SUPABASE_URL = LOCAL_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = LOCAL_SERVICE_ROLE_KEY;

function q(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", DB_CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A"],
    { input: sql, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
  )
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function localClient(): SupabaseClient {
  return createClient(LOCAL_SUPABASE_URL, LOCAL_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

describe("mobileLoginRateLimit", () => {
  const clientA = localClient();
  const clientB = localClient();
  const clientC = localClient();
  let rateLimit: typeof import("@/lib/mobile/mobileLoginRateLimit");

  beforeAll(async () => {
    q(readFileSync(MIGRATION, "utf8"));
    q(`NOTIFY pgrst, 'reload schema';`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    rateLimit = await import("@/lib/mobile/mobileLoginRateLimit");
  });

  beforeEach(async () => {
    await rateLimit._resetMobileLoginRateLimitStoreForTests(clientA);
  });

  it("prenota, blocca alla soglia e una finalizzazione idempotente non duplica il fallimento", async () => {
    const key = rateLimit.mobileLoginRateLimitKey("1.2.3.4", "STF-1");
    const reservations: string[] = [];
    for (let i = 0; i < 5; i++) {
      const reserved = await rateLimit.reserveMobileLoginRateLimit(key, clientA);
      expect(reserved.ok).toBe(true);
      if (reserved.ok) reservations.push(reserved.reservationId);
    }
    const blockedAtReservation = await rateLimit.reserveMobileLoginRateLimit(key, clientA);
    expect(blockedAtReservation.ok).toBe(false);
    if (!blockedAtReservation.ok && blockedAtReservation.reason === "rate_limited") {
      expect(blockedAtReservation.retryAfterSec).toBeGreaterThan(0);
    }

    await rateLimit.finalizeMobileLoginRateLimit(key, reservations[0]!, false, clientA);
    await rateLimit.finalizeMobileLoginRateLimit(key, reservations[0]!, false, clientA);

    const blocked = await rateLimit.checkMobileLoginRateLimit(key, clientA);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.retryAfterSec).toBeGreaterThan(0);
    }

    await rateLimit.resetMobileLoginRateLimit(key, clientA);
    expect((await rateLimit.checkMobileLoginRateLimit(key, clientA)).allowed).toBe(true);
  });

  it("contatori condivisi: richieste concorrenti da istanze diverse concorrono sullo stesso limite", async () => {
    const key = rateLimit.mobileLoginRateLimitKey("10.0.0.1", "ABC");

    const results = await Promise.all([
      rateLimit.reserveMobileLoginRateLimit(key, clientA),
      rateLimit.reserveMobileLoginRateLimit(key, clientB),
      rateLimit.reserveMobileLoginRateLimit(key, clientA),
      rateLimit.reserveMobileLoginRateLimit(key, clientB),
      rateLimit.reserveMobileLoginRateLimit(key, clientC),
      rateLimit.reserveMobileLoginRateLimit(key, clientB),
    ]);
    const okReservations = results.filter((r): r is { ok: true; reservationId: string } => r.ok);
    const limitedReservations = results.filter(
      (r): r is { ok: false; reason: "rate_limited"; retryAfterSec: number } =>
        !r.ok && r.reason === "rate_limited",
    );
    expect(okReservations).toHaveLength(5);
    expect(limitedReservations).toHaveLength(1);

    const blocked = await rateLimit.checkMobileLoginRateLimit(key, clientA);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.retryAfterSec).toBeGreaterThan(0);
    }

    const { data, error } = await clientC
      .from("mobile_login_rate_limits")
      .select("key, status")
      .eq("key", key)
      .eq("status", "pending");
    expect(error).toBeNull();
    expect(data).toHaveLength(5);
  });

  it("store indisponibile: la prenotazione fallisce, check resta fail-open e finalize/reset non lanciano", async () => {
    const key = rateLimit.mobileLoginRateLimitKey("127.0.0.1", "DOWN");
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: "db down" } });
    const broken = { rpc } as unknown as SupabaseClient;

    await expect(rateLimit.reserveMobileLoginRateLimit(key, broken)).resolves.toEqual({
      ok: false,
      reason: "store_unavailable",
    });
    await expect(rateLimit.finalizeMobileLoginRateLimit(key, crypto.randomUUID(), false, broken)).resolves.toBeUndefined();
    await expect(rateLimit.resetMobileLoginRateLimit(key, broken)).resolves.toBeUndefined();
    await expect(rateLimit.checkMobileLoginRateLimit(key, broken)).resolves.toEqual({ allowed: true });
  });
});
