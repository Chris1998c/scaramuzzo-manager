import { splitAgendaTimestamp } from "@/lib/agenda/agendaTimestamp";

/** Allineato a appointments_for_whatsapp_reminder_v1 (finestra ~23–25h). */
export const APPOINTMENT_REMINDER_WINDOW_MIN_HOURS = 23;
export const APPOINTMENT_REMINDER_WINDOW_MAX_HOURS = 25;

const EXCLUDED_STATUSES = new Set([
  "cancelled",
  "done",
  "in_sala",
  "no_show",
  "noshow",
]);

/**
 * Interpreta start_time agenda (naive wall-clock) come Europe/Rome → epoch ms.
 * Stesso criterio del cast Postgres `start_time AT TIME ZONE 'Europe/Rome'`.
 */
export function agendaStartTimeEuropeRomeToUtcMs(startTime: string): number {
  const { date, time } = splitAgendaTimestamp(startTime);
  const [y, mo, d] = date.split("-").map((x) => Number(x));
  const [hh, mm, ss] = (time || "00:00:00").split(":").map((x) => Number(x));
  if (![y, mo, d].every((n) => Number.isFinite(n) && n > 0)) return Number.NaN;

  const utcGuess = Date.UTC(y, mo - 1, d, hh || 0, mm || 0, ss || 0);
  const offsetMin = europeRomeOffsetMinutes(new Date(utcGuess));
  if (!Number.isFinite(offsetMin)) return Number.NaN;
  return utcGuess - offsetMin * 60_000;
}

function europeRomeOffsetMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Rome",
    timeZoneName: "shortOffset",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  const tzName = String(get("timeZoneName") ?? "");
  const m = tzName.match(/GMT([+-]\d{1,2})(?::?(\d{2}))?/i);
  if (!m) return Number.NaN;
  const hours = Number(m[1]);
  const mins = Number(m[2] ?? "0");
  return hours * 60 + Math.sign(hours || 1) * mins;
}

/**
 * True se l'appuntamento è ancora futuro ma la finestra cron 23–25h è già chiusa
 * (prenotato dopo l'orario previsto del promemoria).
 */
export function shouldEnqueueLateAppointmentReminder(args: {
  startTime: string;
  status: string;
  now?: Date;
}): boolean {
  const status = String(args.status ?? "")
    .trim()
    .toLowerCase();
  if (!status || EXCLUDED_STATUSES.has(status)) return false;
  if (status !== "scheduled" && status !== "booked") return false;

  const startMs = agendaStartTimeEuropeRomeToUtcMs(args.startTime);
  if (!Number.isFinite(startMs)) return false;

  const nowMs = (args.now ?? new Date()).getTime();
  if (startMs <= nowMs) return false; // già iniziato

  const hoursUntil = (startMs - nowMs) / 3_600_000;
  return hoursUntil < APPOINTMENT_REMINDER_WINDOW_MIN_HOURS;
}
