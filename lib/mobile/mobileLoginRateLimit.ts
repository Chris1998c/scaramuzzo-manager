import type { SupabaseClient } from "@supabase/supabase-js";

const BLOCK_SEC = 15 * 60;
const RESERVATION_TTL_SEC = 2 * 60;

async function defaultAdminClient(): Promise<SupabaseClient> {
  const mod = await import("@/lib/supabaseAdmin");
  return mod.supabaseAdmin;
}

/**
 * Solo test: pulisce lo store condiviso sul client esplicito.
 * Se lo store non e' raggiungibile, non rompe i test chiamanti.
 */
export async function _resetMobileLoginRateLimitStoreForTests(
  admin?: SupabaseClient,
): Promise<void> {
  const client = admin ?? (await defaultAdminClient());
  try {
    const { error } = await client
      .from("mobile_login_rate_limits")
      .delete()
      .neq("key", "");
    if (error) {
      console.error("[mobileLoginRateLimit] test reset failed:", error.message);
    }
  } catch (e) {
    console.error("[mobileLoginRateLimit] test reset failed:", e);
  }
}

export function getClientIpFromRequest(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "unknown";
}

export function mobileLoginRateLimitKey(ip: string, staffCode: string): string {
  return `${ip}:${String(staffCode).trim().toLowerCase()}`;
}

export type MobileLoginRateLimitCheck =
  | { allowed: true }
  | { allowed: false; retryAfterSec: number };

export type MobileLoginRateLimitReservation =
  | { ok: true; reservationId: string }
  | { ok: false; reason: "rate_limited"; retryAfterSec: number }
  | { ok: false; reason: "store_unavailable" };

/**
 * Store condiviso backend-only (Postgres/Supabase). Se indisponibile in prenotazione,
 * il caller deve fermarsi con 503 prima di verificare le credenziali.
 */
export async function reserveMobileLoginRateLimit(
  key: string,
  admin?: SupabaseClient,
): Promise<MobileLoginRateLimitReservation> {
  const client = admin ?? (await defaultAdminClient());
  try {
    const { data, error } = await client.rpc("reserve_mobile_login_rate_limit", { p_key: key });
    if (error) {
      console.error("[mobileLoginRateLimit] reserve failed:", error.message);
      return { ok: false, reason: "store_unavailable" };
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) {
      console.error("[mobileLoginRateLimit] reserve failed: empty response");
      return { ok: false, reason: "store_unavailable" };
    }
    if (row.allowed === false) {
      return {
        ok: false,
        reason: "rate_limited",
        retryAfterSec: Math.max(1, Number(row.retry_after_sec) || BLOCK_SEC),
      };
    }
    const reservationId = String(row.reservation_id ?? "").trim();
    if (!reservationId) {
      console.error("[mobileLoginRateLimit] reserve failed: missing reservation_id");
      return { ok: false, reason: "store_unavailable" };
    }
    return { ok: true, reservationId };
  } catch (e) {
    console.error("[mobileLoginRateLimit] reserve failed:", e);
    return { ok: false, reason: "store_unavailable" };
  }
}

export async function finalizeMobileLoginRateLimit(
  key: string,
  reservationId: string,
  success: boolean,
  admin?: SupabaseClient,
): Promise<void> {
  const client = admin ?? (await defaultAdminClient());
  try {
    const { error } = await client.rpc("finalize_mobile_login_rate_limit", {
      p_key: key,
      p_reservation_id: reservationId,
      p_success: success,
    });
    if (error) {
      console.error("[mobileLoginRateLimit] finalize failed:", error.message);
    }
  } catch (e) {
    console.error("[mobileLoginRateLimit] finalize failed:", e);
  }
}

/** Compat: utile nei test per osservare lo stato dopo una prenotazione/finalizzazione. */
export async function checkMobileLoginRateLimit(
  key: string,
  admin?: SupabaseClient,
): Promise<MobileLoginRateLimitCheck> {
  const client = admin ?? (await defaultAdminClient());
  try {
    const { data, error } = await client.rpc("check_mobile_login_rate_limit", { p_key: key });
    if (error) {
      console.error("[mobileLoginRateLimit] check failed:", error.message);
      return { allowed: true };
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row || row.allowed !== false) {
      return { allowed: true };
    }
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Number(row.retry_after_sec) || BLOCK_SEC),
    };
  } catch (e) {
    console.error("[mobileLoginRateLimit] check failed:", e);
    return { allowed: true };
  }
}

export async function resetMobileLoginRateLimit(
  key: string,
  admin?: SupabaseClient,
): Promise<void> {
  const client = admin ?? (await defaultAdminClient());
  try {
    const { error } = await client.rpc("reset_mobile_login_rate_limit", { p_key: key });
    if (error) {
      console.error("[mobileLoginRateLimit] reset failed:", error.message);
    }
  } catch (e) {
    console.error("[mobileLoginRateLimit] reset failed:", e);
  }
}

export function mobileLoginRateLimitReservationTtlSec(): number {
  return RESERVATION_TTL_SEC;
}
