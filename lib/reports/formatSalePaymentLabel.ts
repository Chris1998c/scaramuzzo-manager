/** Etichetta pagamento da record vendita storico (niente default Contanti). */

export type SalePaymentFields = {
  payment_method?: string | null;
  total_amount?: number | null;
  cash_amount?: number | null;
  card_amount?: number | null;
};

function moneyOrNull(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

function formatEuro(n: number): string {
  return n.toFixed(2).replace(".", ",");
}

/**
 * Carta/POS, Contanti, o Misto con importi se presenti; altrimenti «—».
 */
export function formatSalePaymentLabel(sale: SalePaymentFields): string {
  const raw = String(sale.payment_method ?? "")
    .toLowerCase()
    .trim();
  if (!raw) return "—";

  if (raw === "cash" || raw === "contanti") return "Contanti";
  if (raw === "card" || raw === "carta" || raw === "pos" || raw === "electronic") {
    return "Carta/POS";
  }
  if (raw === "mixed" || raw === "misto" || raw === "split") {
    const cash = moneyOrNull(sale.cash_amount);
    const card = moneyOrNull(sale.card_amount);
    if (cash != null && card != null) {
      return `Misto · Contanti € ${formatEuro(cash)} + Carta/POS € ${formatEuro(card)}`;
    }
    return "Misto";
  }
  return "—";
}
