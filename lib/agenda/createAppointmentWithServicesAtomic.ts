import type { SupabaseClient } from "@supabase/supabase-js";

export type CreateAppointmentHeaderAtomic = {
  salon_id: number;
  customer_id: string;
  start_time: string;
  end_time?: string;
  staff_id?: number | null;
  status?: string;
  source?: string | null;
  notes?: string | null;
};

export type CreateAppointmentServiceLineAtomic = {
  service_id: number;
  staff_id: number | null;
  start_time: string;
  duration_minutes: number;
  duration_active?: number | null;
  duration_processing?: number | null;
  need_processing?: boolean | null;
  price: number;
  vat_rate: number;
  is_customer_composition_companion?: boolean | null;
};

/**
 * Persiste testata + servizi in una sola transazione Postgres (RPC).
 * I controlli ruolo/sede/disponibilità devono essere già stati eseguiti dal caller.
 * Callable solo con service_role.
 */
export async function createAppointmentWithServicesAtomic(
  supabase: SupabaseClient,
  args: {
    header: CreateAppointmentHeaderAtomic;
    lines: CreateAppointmentServiceLineAtomic[];
  },
): Promise<{ ok: true; appointmentId: number } | { ok: false; error: Error }> {
  if (!args.lines.length) {
    return { ok: false, error: new Error("Almeno un servizio è obbligatorio") };
  }

  const header: Record<string, unknown> = {
    salon_id: args.header.salon_id,
    customer_id: args.header.customer_id,
    start_time: args.header.start_time,
    status: args.header.status ?? "scheduled",
    source: args.header.source ?? "booking",
    notes: args.header.notes ?? null,
    staff_id: args.header.staff_id ?? null,
  };
  if (args.header.end_time !== undefined) {
    header.end_time = args.header.end_time;
  }

  const lines = args.lines.map((l) => ({
    service_id: l.service_id,
    staff_id: l.staff_id,
    start_time: l.start_time,
    duration_minutes: l.duration_minutes,
    duration_active: l.duration_active ?? null,
    duration_processing: l.duration_processing ?? null,
    need_processing: l.need_processing ?? null,
    price: l.price,
    vat_rate: l.vat_rate,
    is_customer_composition_companion:
      l.is_customer_composition_companion ?? null,
  }));

  const { data, error } = await supabase.rpc("create_appointment_with_services_atomic", {
    p_header: header,
    p_lines: lines,
  });

  if (error) {
    return { ok: false, error: new Error(error.message) };
  }

  const appointmentId =
    typeof data === "number" ? data : Number(data);
  if (!Number.isFinite(appointmentId) || appointmentId <= 0) {
    return { ok: false, error: new Error("Creazione appuntamento fallita") };
  }

  return { ok: true, appointmentId: Math.trunc(appointmentId) };
}
