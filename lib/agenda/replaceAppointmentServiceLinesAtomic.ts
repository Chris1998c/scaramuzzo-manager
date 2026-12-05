import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppointmentHeaderAtomicPatch } from "@/lib/agenda/patchAppointmentServiceLinesAtomic";

export type AppointmentServiceLineReplaceRow = {
  /** Se presente e appartenente all'appuntamento, la riga viene UPDATE (stesso id). */
  id?: number | null;
  service_id: number;
  staff_id?: number | null;
  start_time: string;
  duration_minutes: number;
  duration_active?: number | null;
  duration_processing?: number | null;
  need_processing?: boolean | null;
  price?: number | null;
  vat_rate?: number | null;
};

/**
 * Sostituisce tutte le righe servizio di un appuntamento in una sola TX (RPC).
 * Controlli disponibilità/permessi a carico del caller.
 */
export async function replaceAppointmentServiceLinesAtomic(
  supabase: SupabaseClient,
  args: {
    appointmentId: number;
    lines: AppointmentServiceLineReplaceRow[];
    header?: AppointmentHeaderAtomicPatch | null;
  },
): Promise<{ ok: true } | { ok: false; error: Error }> {
  if (!Number.isFinite(args.appointmentId) || args.appointmentId <= 0) {
    return { ok: false, error: new Error("appointmentId non valido") };
  }
  if (!args.lines.length) {
    return { ok: false, error: new Error("Almeno un servizio obbligatorio") };
  }

  const payload = args.lines.map((l) => {
    const row: Record<string, unknown> = {
      service_id: l.service_id,
      staff_id: l.staff_id ?? null,
      start_time: l.start_time,
      duration_minutes: l.duration_minutes,
      duration_active: l.duration_active ?? null,
      duration_processing: l.duration_processing ?? null,
      need_processing: l.need_processing ?? null,
      price: l.price ?? null,
      vat_rate: l.vat_rate ?? null,
    };
    const lineId = Number(l.id);
    if (Number.isFinite(lineId) && lineId > 0) {
      row.id = Math.trunc(lineId);
    }
    return row;
  });

  let headerPayload: Record<string, unknown> | null = null;
  if (args.header) {
    headerPayload = {};
    if (args.header.customer_id !== undefined) {
      headerPayload.customer_id = args.header.customer_id;
    }
    if (args.header.notes !== undefined) {
      headerPayload.notes = args.header.notes;
    }
    if (args.header.start_time !== undefined) {
      headerPayload.start_time = args.header.start_time;
    }
    if (args.header.end_time !== undefined) {
      headerPayload.end_time = args.header.end_time;
    }
    if (args.header.staff_id_set) {
      headerPayload.staff_id = args.header.staff_id ?? null;
    }
    if (!Object.keys(headerPayload).length) headerPayload = null;
  }

  const { error } = await supabase.rpc("replace_appointment_service_lines_atomic", {
    p_appointment_id: args.appointmentId,
    p_lines: payload,
    p_header: headerPayload,
  });

  if (error) {
    return { ok: false, error: new Error(error.message) };
  }
  return { ok: true };
}
