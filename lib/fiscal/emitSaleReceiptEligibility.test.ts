import { describe, expect, it } from "vitest";
import { computeEmitSaleReceiptEligibility } from "@/lib/fiscal/emitSaleReceiptEligibility";
import { resolveSaleReceiptPayment } from "@/lib/fiscal/resolveSaleReceiptPayment";

const pay = resolveSaleReceiptPayment({
  payment_method: "card",
  total_amount: 50,
});

describe("computeEmitSaleReceiptEligibility", () => {
  it("abilita emit se vendita incassata senza documento né job", () => {
    const r = computeEmitSaleReceiptEligibility({
      saleStatus: "posted",
      fiscalStatus: "not_required",
      hasSaleReceiptDocument: false,
      latestSaleReceiptJob: null,
      payment: pay,
    });
    expect(r.action).toBe("emit");
    expect(r.can_emit).toBe(true);
  });

  it("job in coda → solo stato", () => {
    const r = computeEmitSaleReceiptEligibility({
      saleStatus: "posted",
      fiscalStatus: "queued",
      hasSaleReceiptDocument: false,
      latestSaleReceiptJob: { id: 9, status: "pending" },
      payment: pay,
    });
    expect(r.action).toBe("show_status");
    expect(r.can_emit).toBe(false);
    expect(r.can_retry).toBe(false);
  });

  it("failed certo → Riprova", () => {
    const r = computeEmitSaleReceiptEligibility({
      saleStatus: "posted",
      fiscalStatus: "error",
      hasSaleReceiptDocument: false,
      latestSaleReceiptJob: {
        id: 11,
        status: "failed",
        error_message: "FPMate timeout pre-SOAP",
      },
      payment: pay,
    });
    expect(r.action).toBe("retry");
    expect(r.can_retry).toBe(true);
    expect(r.retry_job_id).toBe(11);
  });

  it("failed incerto → blocca reinvio", () => {
    const r = computeEmitSaleReceiptEligibility({
      saleStatus: "posted",
      fiscalStatus: "error",
      hasSaleReceiptDocument: false,
      latestSaleReceiptJob: {
        id: 12,
        status: "failed",
        error_message: "[reconcile_required] verificare stampante",
      },
      payment: pay,
    });
    expect(r.action).toBe("blocked");
    expect(r.can_retry).toBe(false);
    expect(r.block_reason).toMatch(/incerto/i);
  });

  it("già emesso → niente secondo scontrino", () => {
    const r = computeEmitSaleReceiptEligibility({
      saleStatus: "posted",
      fiscalStatus: "printed",
      hasSaleReceiptDocument: true,
      latestSaleReceiptJob: { id: 3, status: "completed" },
      payment: pay,
    });
    expect(r.can_emit).toBe(false);
    expect(r.block_reason).toMatch(/già emesso/i);
  });
});
