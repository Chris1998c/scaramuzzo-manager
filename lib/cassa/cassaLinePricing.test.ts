import { describe, expect, it } from "vitest";
import {
  cashDiscountEurFromPct,
  cashTotalAfterDiscount,
  clampDiscountEur,
  discountEurFromPct,
  effectiveLineDiscountEur,
  lineNet,
  parseMoneyInput,
  resolveSaleLineAmounts,
  roundCents,
} from "@/lib/cassa/cassaLinePricing";

describe("cassaLinePricing", () => {
  it("parseMoneyInput accetta virgola e punti migliaia EU", () => {
    expect(parseMoneyInput("10,35")).toBe(10.35);
    expect(parseMoneyInput("10.35")).toBe(10.35);
    expect(parseMoneyInput("1.234,56")).toBe(1234.56);
    expect(parseMoneyInput(" € 69,00 ")).toBe(69);
    expect(parseMoneyInput("")).toBeNull();
  });

  it("15% su €69 → sconto €10,35 e netto €58,65; override a €10 → netto €59", () => {
    const unit = 69;
    const qty = 1;
    const pctDisc = discountEurFromPct(unit, qty, 15);
    expect(pctDisc).toBe(10.35);
    expect(lineNet(unit, qty, pctDisc)).toBe(58.65);

    const manual = clampDiscountEur(unit, qty, 10);
    expect(manual).toBe(10);
    expect(lineNet(unit, qty, manual)).toBe(59);

    expect(
      effectiveLineDiscountEur({
        unitPrice: unit,
        qty,
        mode: "pct",
        discountEur: 999,
        discountPct: 15,
      }),
    ).toBe(10.35);

    expect(
      effectiveLineDiscountEur({
        unitPrice: unit,
        qty,
        mode: "eur",
        discountEur: 10,
        discountPct: 15,
      }),
    ).toBe(10);
  });

  it("roundCents è stabile sui centesimi", () => {
    expect(roundCents(10.349999)).toBe(10.35);
    expect(roundCents(58.65)).toBe(58.65);
  });

  it("resolveSaleLineAmounts: override unitario + discount_eur prevale su %", () => {
    const fromPct = resolveSaleLineAmounts({
      catalogPrice: 80,
      unitPriceOverride: 69,
      qty: 1,
      discountEur: null,
      discountPct: 15,
    });
    expect(fromPct).toEqual({
      unitPrice: 69,
      gross: 69,
      lineDisc: 10.35,
      net: 58.65,
    });

    const manual = resolveSaleLineAmounts({
      catalogPrice: 80,
      unitPriceOverride: 69,
      qty: 1,
      discountEur: 10,
      discountPct: 15,
    });
    expect(manual).toEqual({
      unitPrice: 69,
      gross: 69,
      lineDisc: 10,
      net: 59,
    });
  });

  it("sconto cassa: 15% su €87 → €13,05; override €13 → totale €74", () => {
    const sub = 87;
    const fromPct = cashDiscountEurFromPct(sub, 15);
    expect(fromPct).toBe(13.05);
    expect(cashTotalAfterDiscount(sub, fromPct)).toBe(73.95);
    expect(cashTotalAfterDiscount(sub, 13)).toBe(74);
  });
});
