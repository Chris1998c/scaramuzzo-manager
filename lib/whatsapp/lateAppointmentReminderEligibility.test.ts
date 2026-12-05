import { describe, expect, it } from "vitest";
import {
  agendaStartTimeEuropeRomeToUtcMs,
  shouldEnqueueLateAppointmentReminder,
} from "@/lib/whatsapp/lateAppointmentReminderEligibility";

describe("agendaStartTimeEuropeRomeToUtcMs", () => {
  it("maps Rome winter local to UTC", () => {
    // 2026-12-05 14:00 Europe/Rome = 13:00 UTC
    const ms = agendaStartTimeEuropeRomeToUtcMs("2026-12-05T14:00:00");
    expect(new Date(ms).toISOString()).toBe("2026-12-05T13:00:00.000Z");
  });
});

describe("shouldEnqueueLateAppointmentReminder", () => {
  it("skips early bookings still outside the 23h window (cron will pick them)", () => {
    // Booked Dec 3 for Dec 5 14:00 → ~47h before
    expect(
      shouldEnqueueLateAppointmentReminder({
        startTime: "2026-12-05T14:00:00",
        status: "scheduled",
        now: new Date("2026-12-03T14:00:00+01:00"),
      }),
    ).toBe(false);
  });

  it("enqueues when booked after window close (~21.7h before, like appt 194)", () => {
    expect(
      shouldEnqueueLateAppointmentReminder({
        startTime: "2026-12-05T14:00:00",
        status: "scheduled",
        now: new Date("2026-12-04T16:17:57+01:00"),
      }),
    ).toBe(true);
  });

  it("enqueues same-day booking 30 minutes before", () => {
    expect(
      shouldEnqueueLateAppointmentReminder({
        startTime: "2026-12-05T16:15:00",
        status: "scheduled",
        now: new Date("2026-12-05T15:45:00+01:00"),
      }),
    ).toBe(true);
  });

  it("excludes started / cancelled / done / in_sala", () => {
    const now = new Date("2026-12-05T10:00:00+01:00");
    for (const status of ["cancelled", "done", "in_sala", "no_show"]) {
      expect(
        shouldEnqueueLateAppointmentReminder({
          startTime: "2026-12-05T16:00:00",
          status,
          now,
        }),
      ).toBe(false);
    }
  });

  it("excludes appointments already started", () => {
    expect(
      shouldEnqueueLateAppointmentReminder({
        startTime: "2026-12-05T10:00:00",
        status: "scheduled",
        now: new Date("2026-12-05T10:00:01+01:00"),
      }),
    ).toBe(false);
  });
});
