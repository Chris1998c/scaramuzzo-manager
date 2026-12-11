import type { SupabaseClient } from "@supabase/supabase-js";
import {
  AGENDA_LIST_SELECT,
  normalizeAgendaRows,
  type AgendaAppointment,
} from "@/lib/agenda/agendaContract";
import {
  clampRangeStartToBaseline,
  fetchOperationalBaselineTs,
} from "@/lib/ops/operationalBaselineClient";

type ViewMode = "day" | "week";

type CacheEntry = {
  appointments: AgendaAppointment[];
  savedAt: number;
};

const TTL_MS = 45_000;
const cache = new Map<string, CacheEntry>();

export function agendaAppointmentsCacheKey(
  salonId: number,
  date: string,
  view: ViewMode,
): string {
  return `${salonId}|${view}|${date}`;
}

export function readAgendaAppointmentsSession(
  salonId: number,
  date: string,
  view: ViewMode,
): AgendaAppointment[] | null {
  const key = agendaAppointmentsCacheKey(salonId, date, view);
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.appointments;
}

export function writeAgendaAppointmentsSession(
  salonId: number,
  date: string,
  view: ViewMode,
  appointments: AgendaAppointment[],
): void {
  const key = agendaAppointmentsCacheKey(salonId, date, view);
  cache.set(key, { appointments, savedAt: Date.now() });
}

/**
 * Precarica la giornata Agenda mentre l'utente è In sala,
 * così al click la griglia può partire già popolata.
 */
export async function warmAgendaDayAppointmentsSession(
  supabase: SupabaseClient,
  salonId: number,
  date: string,
): Promise<void> {
  if (!Number.isFinite(salonId) || salonId <= 0) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;

  const existing = readAgendaAppointmentsSession(salonId, date, "day");
  if (existing) return;

  const startRange = `${date}T00:00:00`;
  const endRange = `${date}T23:59:59`;
  const baselineTs = await fetchOperationalBaselineTs(supabase);
  const effectiveStart = clampRangeStartToBaseline(startRange, baselineTs);
  if (effectiveStart > endRange) {
    writeAgendaAppointmentsSession(salonId, date, "day", []);
    return;
  }

  const { data: raw, error } = await supabase
    .from("appointments")
    .select(AGENDA_LIST_SELECT)
    .eq("salon_id", salonId)
    .gte("start_time", effectiveStart)
    .lte("start_time", endRange)
    .order("start_time", { ascending: true })
    .order("start_time", {
      foreignTable: "appointment_services",
      ascending: true,
    });

  if (error) {
    console.warn("[agenda] warm day appointments:", error.message);
    return;
  }

  writeAgendaAppointmentsSession(
    salonId,
    date,
    "day",
    normalizeAgendaRows((raw ?? []) as unknown[]),
  );
}
