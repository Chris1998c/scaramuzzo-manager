import { describe, expect, it } from "vitest";

import { buildCustomerTimeline } from "@/lib/reports/buildCustomerTimeline";

describe("buildCustomerTimeline", () => {
  it("unisce appuntamenti, spese e righe per data", () => {
    const { entries, total_spent } = buildCustomerTimeline({
      appointments: [
        { id: 1, start_time: "2026-05-20T10:00:00", status: "done", service_label: "Colore" },
        { id: 2, start_time: "2026-05-10T10:00:00", status: "no_show", service_label: "Taglio" },
      ],
      sales: [{ id: 10, date: "2026-05-18T15:00:00", total_amount: 80 }],
      saleItems: [
        {
          id: 100,
          sale_id: 10,
          product_id: "p1",
          quantity: 1,
          price: 25,
          sale_date: "2026-05-18",
          label: "Shampoo",
        },
      ],
    });

    expect(total_spent).toBe(80);
    expect(entries[0]?.date).toBe("2026-05-20");
    expect(entries.some((e) => e.kind === "noshow")).toBe(true);
    expect(entries.some((e) => e.kind === "product")).toBe(true);
  });

  it("completedVisitsOnly: solo done passati, prima del limit; esclude futuri/noshow/in corso", () => {
    const { entries, total_spent } = buildCustomerTimeline(
      {
        appointments: [
          {
            id: 10,
            start_time: "2030-06-15T10:00:00",
            status: "done",
            service_label: "Futuro anomalo",
          },
          {
            id: 11,
            start_time: "2026-05-01T10:00:00",
            status: "done",
            service_label: "Erbe Botaniche, Piega",
          },
          {
            id: 12,
            start_time: "2026-12-29T10:00:00",
            status: "scheduled",
            service_label: "Taglio futuro",
          },
          {
            id: 13,
            start_time: "2026-05-02T10:00:00",
            status: "no_show",
            service_label: "No-show",
          },
          {
            id: 14,
            start_time: "2026-05-03T10:00:00",
            status: "in_sala",
            service_label: "In corso",
          },
          {
            id: 15,
            start_time: "2026-04-01T10:00:00",
            status: "cancelled",
            service_label: "Annullato",
          },
          {
            id: 99,
            start_time: "2026-03-01T10:00:00",
            status: "done",
            service_label: "Da escludere",
          },
        ],
        sales: [{ id: 1, date: "2026-05-01", total_amount: 78 }],
        saleItems: [
          {
            id: 1,
            sale_id: 1,
            service_id: 1,
            sale_date: "2026-05-01",
            label: "Erbe",
            price: 50,
            quantity: 1,
          },
        ],
      },
      {
        completedVisitsOnly: true,
        excludeAppointmentId: 99,
        today: "2026-12-03",
        limit: 12,
      },
    );

    expect(total_spent).toBe(78);
    expect(entries.map((e) => e.id)).toEqual(["appt-11"]);
    expect(entries[0]?.detail).toBe("Erbe Botaniche, Piega");
    expect(entries.some((e) => e.kind === "noshow")).toBe(false);
    expect(entries.some((e) => e.kind === "spesa")).toBe(false);
    expect(entries.some((e) => e.kind === "service")).toBe(false);
  });
});
