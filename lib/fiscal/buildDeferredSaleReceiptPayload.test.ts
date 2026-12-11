import { describe, expect, it } from "vitest";
import { buildDeferredSaleReceiptPayload } from "@/lib/fiscal/buildDeferredSaleReceiptPayload";
import { resolveSaleReceiptPayment } from "@/lib/fiscal/resolveSaleReceiptPayment";

const profile = {
  legal_name: "Test SRL",
  vat_number: "IT000",
  printer_model: "FP81",
  printer_serial: "SN1",
};

describe("buildDeferredSaleReceiptPayload", () => {
  it("POS: payment_method card nel payload", () => {
    const payment = resolveSaleReceiptPayment({
      payment_method: "card",
      total_amount: 25,
    });
    expect(payment.ok).toBe(true);
    if (!payment.ok) return;
    const payload = buildDeferredSaleReceiptPayload({
      saleId: 9001,
      totalAmount: 25,
      globalDiscount: 0,
      items: [
        {
          kind: "service",
          name: "Piega",
          quantity: 1,
          unit_price: 25,
          line_discount: 0,
          vat_rate: 22,
        },
      ],
      payment,
      profile,
    });
    expect(payload.sale_id).toBe(9001);
    expect(payload.payment_method).toBe("card");
    expect(payload.total_amount).toBe(25);
  });

  it("misto: conserva cash_amount e card_amount", () => {
    const payment = resolveSaleReceiptPayment({
      payment_method: "mixed",
      total_amount: 100,
      cash_amount: 40,
      card_amount: 60,
    });
    expect(payment.ok).toBe(true);
    if (!payment.ok) return;
    const payload = buildDeferredSaleReceiptPayload({
      saleId: 9002,
      totalAmount: 100,
      globalDiscount: 0,
      items: [
        {
          kind: "service",
          name: "Colore",
          quantity: 1,
          unit_price: 100,
          line_discount: 0,
          vat_rate: 22,
        },
      ],
      payment,
      profile,
    });
    expect(payload.payment_method).toBe("mixed");
    expect(payload.cash_amount).toBe(40);
    expect(payload.card_amount).toBe(60);
  });
});
