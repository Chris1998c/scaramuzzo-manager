import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

export type AgendaAppointmentServiceInsertRow = {
  appointment_id: number;
  service_id: number;
  staff_id: number | null;
  start_time: string;
  duration_minutes: number;
  duration_active?: number | null;
  duration_processing?: number | null;
  need_processing?: boolean | null;
  price?: number | null;
  vat_rate?: number | null;
};

/**
 * Insert riga servizio Agenda con bypass overlap DB (stessa TX della RPC).
 * Solo service_role / flusso Agenda manuale.
 */
export async function agendaInsertAppointmentService(
  supabase: SupabaseClient,
  row: AgendaAppointmentServiceInsertRow,
): Promise<{ ok: true; id: number } | { ok: false; error: Error }> {
  const { data, error } = await supabase.rpc("agenda_insert_appointment_service", {
    p_row: row,
  });
  if (error) {
    return { ok: false, error: new Error(error.message) };
  }
  const id = Number(data);
  if (!Number.isFinite(id) || id <= 0) {
    return { ok: false, error: new Error("agenda_insert_appointment_service: id non valido") };
  }
  return { ok: true, id };
}

/**
 * Update riga servizio Agenda (drag/resize/staff) con bypass overlap DB.
 */
export async function agendaUpdateAppointmentService(
  supabase: SupabaseClient,
  lineId: number,
  patch: {
    start_time?: string;
    duration_minutes?: number;
    staff_id?: number | null;
  },
): Promise<{ ok: true } | { ok: false; error: Error }> {
  if (!Number.isFinite(lineId) || lineId <= 0) {
    return { ok: false, error: new Error("agenda_update_appointment_service: id non valido") };
  }
  const { error } = await supabase.rpc("agenda_update_appointment_service", {
    p_id: lineId,
    p_patch: patch,
  });
  if (error) {
    return { ok: false, error: new Error(error.message) };
  }
  return { ok: true };
}
