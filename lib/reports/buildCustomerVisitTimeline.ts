import { formatSalePaymentLabel } from "@/lib/reports/formatSalePaymentLabel";

export type CustomerVisitLine = {
  id: string;
  kind: "service" | "product";
  /** Nome storico se disponibile; altrimenti null → UI «—». */
  label: string | null;
  price: number | null;
  quantity: number | null;
  /** % sconto riga derivata da sconto € storico / (prezzo×qty); null se assente. */
  discount_pct: number | null;
  staff_name: string | null;
};

export type CustomerVisitSale = {
  id: string;
  sale_id: number;
  date: string;
  total_paid: number | null;
  payment_label: string;
  /** Sconto di conto (sales.discount) se > 0; non ripartito sulle righe. */
  bill_discount: number | null;
  lines: CustomerVisitLine[];
};

export type CustomerVisitDayGroup = {
  date: string;
  sales: CustomerVisitSale[];
};

export type CustomerVisitSaleInput = {
  id: number | string;
  date?: string | null;
  total_amount?: number | null;
  payment_method?: string | null;
  discount?: number | null;
  cash_amount?: number | null;
  card_amount?: number | null;
};

export type CustomerVisitLineInput = {
  id?: number | string | null;
  sale_id: number | string;
  service_id?: number | string | null;
  product_id?: number | string | null;
  quantity?: number | null;
  price?: number | null;
  /** Sconto riga in € (storico sale_items.discount). */
  discount?: number | null;
  label?: string | null;
  staff_name?: string | null;
};

function ymd(raw: string | null | undefined): string {
  return String(raw ?? "").slice(0, 10);
}

function moneyOrNull(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function lineDiscountPct(price: number | null, qty: number | null, discountEur: number | null): number | null {
  if (price == null || discountEur == null || discountEur <= 0) return null;
  const q = qty != null && qty > 0 ? qty : 1;
  const gross = Math.round(price * q * 100) / 100;
  if (!(gross > 0)) return null;
  const pct = (discountEur / gross) * 100;
  if (!Number.isFinite(pct) || pct <= 0) return null;
  return Math.round(pct * 100) / 100;
}

/**
 * Conti vendita raggruppati per data (più recente prima).
 * Stesso giorno → più conti separati. Solo dati storici in input.
 */
export function buildCustomerVisitTimeline(input: {
  sales: CustomerVisitSaleInput[];
  saleItems: CustomerVisitLineInput[];
  limit?: number;
}): { days: CustomerVisitDayGroup[]; total_spent: number } {
  const limit = input.limit ?? 40;
  const itemsBySale = new Map<number, CustomerVisitLineInput[]>();
  for (const it of input.saleItems) {
    const sid = Number(it.sale_id);
    if (!Number.isFinite(sid) || sid <= 0) continue;
    const list = itemsBySale.get(sid) ?? [];
    list.push(it);
    itemsBySale.set(sid, list);
  }

  const salesSorted = [...input.sales]
    .map((s) => ({
      ...s,
      _id: Number(s.id),
      _date: ymd(s.date),
    }))
    .filter((s) => Number.isFinite(s._id) && s._id > 0 && Boolean(s._date))
    .sort((a, b) => {
      if (a._date < b._date) return 1;
      if (a._date > b._date) return -1;
      return b._id - a._id;
    })
    .slice(0, limit);

  let totalSpent = 0;
  const byDate = new Map<string, CustomerVisitSale[]>();

  for (const s of salesSorted) {
    const total = moneyOrNull(s.total_amount);
    if (total != null) totalSpent += total;
    const billDisc = moneyOrNull(s.discount);
    const linesRaw = itemsBySale.get(s._id) ?? [];
    const lines: CustomerVisitLine[] = linesRaw.map((it, idx) => {
      const price = moneyOrNull(it.price);
      const qty = (() => {
        const q = Number(it.quantity);
        return Number.isFinite(q) && q > 0 ? q : null;
      })();
      const discEur = moneyOrNull(it.discount);
      const label = String(it.label ?? "").trim() || null;
      const staff = String(it.staff_name ?? "").trim() || null;
      const isProduct = it.product_id != null && it.product_id !== "";
      return {
        id: String(it.id ?? `${s._id}-${idx}`),
        kind: isProduct ? "product" : "service",
        label,
        price,
        quantity: qty,
        discount_pct: lineDiscountPct(price, qty, discEur),
        staff_name: staff,
      };
    });

    const visit: CustomerVisitSale = {
      id: `sale-${s._id}`,
      sale_id: s._id,
      date: s._date,
      total_paid: total,
      payment_label: formatSalePaymentLabel(s),
      bill_discount: billDisc != null && billDisc > 0 ? billDisc : null,
      lines,
    };

    const dayList = byDate.get(s._date) ?? [];
    dayList.push(visit);
    byDate.set(s._date, dayList);
  }

  const days: CustomerVisitDayGroup[] = [...byDate.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .map(([date, sales]) => ({ date, sales }));

  return {
    days,
    total_spent: Math.round(totalSpent * 100) / 100,
  };
}
