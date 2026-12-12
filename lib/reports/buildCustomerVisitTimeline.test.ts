import { describe, expect, it } from "vitest";
import { buildCustomerVisitTimeline } from "./buildCustomerVisitTimeline";

describe("buildCustomerVisitTimeline", () => {
  it("raggruppa per data, conti separati, sconto riga % e sconto conto", () => {
    const { days, total_spent } = buildCustomerVisitTimeline({
      sales: [
        {
          id: 2,
          date: "2026-12-10",
          total_amount: 90,
          payment_method: "mixed",
          cash_amount: 40,
          card_amount: 50,
          discount: 10,
        },
        {
          id: 1,
          date: "2026-12-10",
          total_amount: 50,
          payment_method: "card",
          discount: 0,
        },
        {
          id: 3,
          date: "2026-12-01",
          total_amount: 70,
          payment_method: "cash",
          discount: 0,
        },
      ],
      saleItems: [
        {
          id: 10,
          sale_id: 1,
          service_id: 1,
          price: 50,
          quantity: 1,
          discount: 0,
          label: "Piega",
          staff_name: "Sara",
        },
        {
          id: 20,
          sale_id: 2,
          service_id: 2,
          price: 80,
          quantity: 1,
          discount: 16,
          label: "Colore",
          staff_name: "Massimo",
        },
        {
          id: 21,
          sale_id: 2,
          product_id: 9,
          price: 20,
          quantity: 1,
          discount: 0,
          label: "Shampoo",
          staff_name: "Agnese",
        },
        {
          id: 30,
          sale_id: 3,
          service_id: 3,
          price: 70,
          quantity: 1,
          discount: 0,
          label: "Taglio",
          staff_name: "Sofia",
        },
      ],
    });

    expect(total_spent).toBe(210);
    expect(days.map((d) => d.date)).toEqual(["2026-12-10", "2026-12-01"]);
    expect(days[0]!.sales).toHaveLength(2);
    expect(days[0]!.sales.map((s) => s.sale_id)).toEqual([2, 1]);

    const mixed = days[0]!.sales[0]!;
    expect(mixed.payment_label).toContain("Misto");
    expect(mixed.bill_discount).toBe(10);
    expect(mixed.lines[0]!.discount_pct).toBe(20);
    expect(mixed.lines[0]!.staff_name).toBe("Massimo");
    expect(mixed.lines[1]!.discount_pct).toBeNull();
    expect(mixed.lines[1]!.kind).toBe("product");

    const cardSale = days[0]!.sales[1]!;
    expect(cardSale.payment_label).toBe("Carta/POS");
    expect(cardSale.bill_discount).toBeNull();
  });

  it("dati mancanti → null (UI —), niente catalogo inventato", () => {
    const { days } = buildCustomerVisitTimeline({
      sales: [{ id: 1, date: "2026-11-01", total_amount: null, payment_method: null }],
      saleItems: [
        {
          id: 1,
          sale_id: 1,
          service_id: 1,
          price: null,
          discount: null,
          label: null,
          staff_name: null,
        },
      ],
    });
    const sale = days[0]!.sales[0]!;
    expect(sale.total_paid).toBeNull();
    expect(sale.payment_label).toBe("—");
    expect(sale.lines[0]!.label).toBeNull();
    expect(sale.lines[0]!.price).toBeNull();
    expect(sale.lines[0]!.discount_pct).toBeNull();
    expect(sale.lines[0]!.staff_name).toBeNull();
  });
});
