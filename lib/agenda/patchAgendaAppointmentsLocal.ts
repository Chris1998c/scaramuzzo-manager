import {
  computeHeaderFromLines,
  type AgendaAppointment,
} from "@/lib/agenda/agendaContract";

export type AppointmentLineLocalPatch = {
  start_time?: string;
  staff_id?: number | null;
  duration_minutes?: number;
};

/** Aggiorna solo la riga (e header derivato) senza reload giorno. */
export function applyAppointmentLineLocalPatch(
  appointments: AgendaAppointment[],
  appointmentId: number,
  lineId: number,
  patch: AppointmentLineLocalPatch,
): AgendaAppointment[] {
  if (!appointments.length) return appointments;
  let touched = false;
  const next = appointments.map((app) => {
    if (Number(app.id) !== Number(appointmentId)) return app;
    const lines = app.appointment_services ?? [];
    if (!lines.length) return app;
    let lineTouched = false;
    const patchedLines = lines.map((ln) => {
      if (Number(ln.id) !== Number(lineId)) return ln;
      lineTouched = true;
      return {
        ...ln,
        ...(patch.start_time !== undefined ? { start_time: patch.start_time } : {}),
        ...(patch.staff_id !== undefined ? { staff_id: patch.staff_id } : {}),
        ...(patch.duration_minutes !== undefined
          ? { duration_minutes: patch.duration_minutes }
          : {}),
      };
    });
    if (!lineTouched) return app;
    touched = true;
    const header = computeHeaderFromLines(patchedLines);
    return {
      ...app,
      appointment_services: patchedLines,
      start_time: header.start_time,
      end_time: header.end_time,
      staff_id: header.staff_id,
    };
  });
  return touched ? next : appointments;
}

export function upsertAppointmentLocal(
  appointments: AgendaAppointment[],
  next: AgendaAppointment,
): AgendaAppointment[] {
  let found = false;
  const out = appointments.map((app) => {
    if (Number(app.id) !== Number(next.id)) return app;
    found = true;
    return next;
  });
  return found ? out : [...out, next];
}

export function removeAppointmentLocal(
  appointments: AgendaAppointment[],
  appointmentId: number,
): AgendaAppointment[] {
  const next = appointments.filter((app) => Number(app.id) !== Number(appointmentId));
  return next.length === appointments.length ? appointments : next;
}
