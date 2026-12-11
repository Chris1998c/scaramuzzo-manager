import { describe, expect, it } from "vitest";
import { resolveSaleReceiptPayment } from "@/lib/fiscal/resolveSaleReceiptPayment";

describe("resolveSaleReceiptPayment", () => {
  it("POS/Carta → elettronico, intero importo", () => {
    const r = resolveSaleReceiptPayment({
      payment_method: "card",
      total_amount: 42.5,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.bridge_payment_method).toBe("card");
    expect(r.card_amount).toBe(42.5);
    expect(r.cash_amount).toBe(0);
    expect(r.label).toMatch(/elettronico/i);
  });

  it("Contanti → contanti", () => {
    const r = resolveSaleReceiptPayment({
      payment_method: "cash",
      total_amount: 30,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.bridge_payment_method).toBe("cash");
    expect(r.cash_amount).toBe(30);
    expect(r.card_amount).toBe(0);
  });

  it("misto conserva i due importi se sommano al totale", () => {
    const r = resolveSaleReceiptPayment({
      payment_method: "mixed",
      total_amount: 100,
      cash_amount: 40,
      card_amount: 60,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payment_method).toBe("mixed");
    expect(r.cash_amount).toBe(40);
    expect(r.card_amount).toBe(60);
  });

  it("dato mancante: nessun default Contanti", () => {
    const r = resolveSaleReceiptPayment({
      payment_method: null,
      total_amount: 20,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/assente|impossibile/i);
    expect(r.error).not.toMatch(/^Contanti/);
  });

  it("misto con importi che non tornano → blocco", () => {
    const r = resolveSaleReceiptPayment({
      payment_method: "mixed",
      total_amount: 100,
      cash_amount: 30,
      card_amount: 50,
    });
    expect(r.ok).toBe(false);
  });
});
