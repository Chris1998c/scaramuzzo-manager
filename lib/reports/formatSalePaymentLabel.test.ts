import { describe, expect, it } from "vitest";
import { formatSalePaymentLabel } from "./formatSalePaymentLabel";

describe("formatSalePaymentLabel", () => {
  it("contanti e carta", () => {
    expect(formatSalePaymentLabel({ payment_method: "cash" })).toBe("Contanti");
    expect(formatSalePaymentLabel({ payment_method: "card" })).toBe("Carta/POS");
  });

  it("misto con importi", () => {
    expect(
      formatSalePaymentLabel({
        payment_method: "mixed",
        cash_amount: 40,
        card_amount: 60,
      }),
    ).toBe("Misto · Contanti € 40,00 + Carta/POS € 60,00");
  });

  it("misto senza importi o metodo assente", () => {
    expect(formatSalePaymentLabel({ payment_method: "mixed" })).toBe("Misto");
    expect(formatSalePaymentLabel({ payment_method: null })).toBe("—");
  });
});
