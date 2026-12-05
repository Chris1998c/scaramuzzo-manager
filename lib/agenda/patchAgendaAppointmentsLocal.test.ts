import { describe, expect, it } from "vitest";
import type { AgendaAppointment } from "@/lib/agenda/agendaContract";
import {
  applyAppointmentLineLocalPatch,
  removeAppointmentLocal,
  upsertAppointmentLocal,
} from "@/lib/agenda/patchAgendaAppointmentsLocal";

function appt(partial: Partial<AgendaAppointment> & { id: number }): AgendaAppointment {
  return {
    start_time: "2026-12-05T10:00:00",
    end_time: "2026-12-05T10:30:00",
    status: "booked",
    sale_id: null,
    notes: null,
    source: null,
    staff_id: 201,
    customer_id: "c1",
    customers: { first_name: "A", last_name: "B" },
    appointment_services: [
      {
        id: 1,
        appointment_id: partial.id,
        service_id: 9,
        start_time: "2026-12-05T10:00:00",
        duration_minutes: 30,
        duration_active: 30,
        duration_processing: null,
        need_processing: false,
        staff_id: 201,
        is_customer_composition_companion: false,
        services: { id: 9, name: "Piega", duration: 30, color_code: "#aaa" },
      },
    ],
    ...partial,
  };
}

describe("applyAppointmentLineLocalPatch", () => {
  it("updates only the target line and recomputes header", () => {
    const list = [appt({ id: 10 }), appt({ id: 11 })];
    const next = applyAppointmentLineLocalPatch(list, 10, 1, {
      start_time: "2026-12-05T10:15:00",
      staff_id: 202,
    });
    expect(next[0].appointment_services[0].start_time).toBe("2026-12-05T10:15:00");
    expect(next[0].appointment_services[0].staff_id).toBe(202);
    expect(next[0].start_time).toBe("2026-12-05T10:15:00");
    expect(next[0].end_time).toBe("2026-12-05T10:45:00");
    expect(next[0].staff_id).toBe(202);
    expect(next[1]).toBe(list[1]);
  });

  it("no-ops when line is missing", () => {
    const list = [appt({ id: 10 })];
    const next = applyAppointmentLineLocalPatch(list, 10, 999, {
      start_time: "2026-12-05T11:00:00",
    });
    expect(next).toBe(list);
  });
});

describe("upsert/remove appointment local", () => {
  it("replaces by id", () => {
    const list = [appt({ id: 10 })];
    const replaced = appt({ id: 10, notes: "x" });
    expect(upsertAppointmentLocal(list, replaced)[0].notes).toBe("x");
  });

  it("removes by id", () => {
    const list = [appt({ id: 10 }), appt({ id: 11 })];
    expect(removeAppointmentLocal(list, 10).map((a) => a.id)).toEqual([11]);
  });
});
