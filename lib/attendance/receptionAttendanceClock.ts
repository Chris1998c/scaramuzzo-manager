import type { SupabaseClient } from "@supabase/supabase-js";

import { MOBILE_CLOCK_MIN_INTERVAL_SEC } from "@/lib/mobile/mobileAttendanceClockInsert";

export type ReceptionClockExpectedType = "in" | "out";

export type ReceptionClockInsertParams = {
  staffId: number;
  salonId: number;
  expectedType: ReceptionClockExpectedType;
  recordedByUserId: string;
  minIntervalSec?: number;
};

export type ReceptionClockInsertResult =
  | {
      ok: true;
      newStatus: "in" | "out";
      logId: number;
      source: "reception";
    }
  | {
      ok: false;
      code: "too_soon" | "wrong_state" | "rpc_error";
      message: string;
      retryAfterSec?: number;
    };

export async function insertReceptionAttendanceClock(
  supabase: SupabaseClient,
  params: ReceptionClockInsertParams,
): Promise<ReceptionClockInsertResult> {
  const minInterval =
    params.minIntervalSec != null && Number.isFinite(params.minIntervalSec)
      ? Math.max(0, Math.floor(params.minIntervalSec))
      : MOBILE_CLOCK_MIN_INTERVAL_SEC;

  const { data, error } = await supabase.rpc("reception_attendance_clock_insert", {
    p_staff_id: params.staffId,
    p_salon_id: params.salonId,
    p_expected_type: params.expectedType,
    p_recorded_by_user_id: params.recordedByUserId,
    p_min_interval_seconds: minInterval,
  });

  if (error) {
    const msg = error.message ?? "rpc_error";
    if (/troppo presto|too_soon/i.test(msg)) {
      return { ok: false, code: "too_soon", message: msg, retryAfterSec: minInterval };
    }
    if (/stato non coerente|wrong_state/i.test(msg)) {
      return { ok: false, code: "wrong_state", message: msg };
    }
    return { ok: false, code: "rpc_error", message: msg };
  }

  const row = data as { new_status?: unknown; log_id?: unknown } | null;
  const status = row?.new_status === "out" ? "out" : row?.new_status === "in" ? "in" : null;
  const logId = Number(row?.log_id);
  if (!status || !Number.isInteger(logId) || logId <= 0) {
    return { ok: false, code: "rpc_error", message: "Risposta clock reception non valida" };
  }
  return { ok: true, newStatus: status, logId, source: "reception" };
}

/** Ultimo type per staff (null = mai timbrato → fuori / prossimo = in). */
export async function loadLatestAttendanceTypeByStaffIds(
  supabase: SupabaseClient,
  staffIds: number[],
): Promise<Map<number, "in" | "out">> {
  const out = new Map<number, "in" | "out">();
  if (!staffIds.length) return out;

  const { data, error } = await supabase
    .from("attendance_logs")
    .select("staff_id, type, created_at, id")
    .in("staff_id", staffIds)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false });

  if (error) throw error;

  for (const row of data ?? []) {
    const sid = Number((row as { staff_id: unknown }).staff_id);
    if (!Number.isInteger(sid) || sid <= 0 || out.has(sid)) continue;
    const t = String((row as { type: unknown }).type ?? "");
    out.set(sid, t === "in" ? "in" : "out");
  }
  return out;
}
