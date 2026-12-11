import {
  allocateSaleGlobalDiscount,
  roundMoney2,
} from "@/lib/reports/allocateSaleGlobalDiscount";
import type { ResolvedSaleReceiptPayment } from "@/lib/fiscal/resolveSaleReceiptPayment";

export type DeferredSaleItemRow = {
  kind: "service" | "product";
  name: string;
  quantity: number;
  unit_price: number;
  line_discount: number;
  vat_rate: number;
};

export type FiscalProfileBits = {
  legal_name: string;
  vat_number: string;
  printer_model: string;
  printer_serial: string;
};

/**
 * Payload sale_receipt allineato a close cassa, dalla vendita già salvata.
 */
export function buildDeferredSaleReceiptPayload(args: {
  saleId: number;
  totalAmount: number;
  globalDiscount: number;
  items: DeferredSaleItemRow[];
  payment: Extract<
    ResolvedSaleReceiptPayment,
    { ok: true }
  >;
  profile: FiscalProfileBits;
}): Record<string, unknown> {
  const finalTotal = roundMoney2(args.totalAmount);
  const globalDiscountAmount = roundMoney2(Math.max(0, args.globalDiscount));

  const allocated = allocateSaleGlobalDiscount({
    lines: args.items.map((it, index) => ({
      price: it.unit_price,
      quantity: it.quantity,
      lineDiscount: it.line_discount,
      lineId: index,
    })),
    saleTotal: finalTotal,
    explicitGlobal: globalDiscountAmount,
  });

  const items = args.items.map((it, i) => {
    const qty = Math.max(0, Math.trunc(it.quantity));
    const total = allocated.lines[i]?.lineTotalGross ?? 0;
    const unit_price = qty > 0 ? roundMoney2(total / qty) : roundMoney2(total);
    return {
      type: it.kind,
      name: it.name.trim() || (it.kind === "service" ? "SERVIZIO" : "PRODOTTO"),
      quantity: qty,
      unit_price,
      total,
      department: 1,
      vat_rate: Number.isFinite(it.vat_rate) ? it.vat_rate : 22,
    };
  });

  const payment = args.payment;
  const base: Record<string, unknown> = {
    sale_id: args.saleId,
    total_amount: finalTotal,
    payment_method: payment.bridge_payment_method,
    legal_name: args.profile.legal_name,
    vat_number: args.profile.vat_number,
    printer_model: args.profile.printer_model,
    printer_serial: args.profile.printer_serial,
    requested_at: new Date().toISOString(),
    deferred_emit: true,
    items,
  };

  if (payment.payment_method === "mixed") {
    base.cash_amount = payment.cash_amount;
    base.card_amount = payment.card_amount;
    base.payments = [
      { method: "cash", amount: payment.cash_amount },
      { method: "card", amount: payment.card_amount },
    ];
  }

  return base;
}
