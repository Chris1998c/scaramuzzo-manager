/**
 * Pagamento scontrino da vendita già registrata.
 * Mai default a Contanti: senza dato chiaro → blocco.
 */

export type SalePaymentSource = {
  payment_method: string | null | undefined;
  total_amount: number;
  /** Opzionale: ripartizione mista già salvata sulla vendita. */
  cash_amount?: number | null;
  card_amount?: number | null;
};

export type ResolvedSaleReceiptPayment =
  | {
      ok: true;
      /** Valore bridge / payload (allineato a close cassa). */
      payment_method: "cash" | "card" | "mixed";
      /** Etichetta sola lettura per reception. */
      label: string;
      total_amount: number;
      cash_amount: number;
      card_amount: number;
      /** Per bridge Epson: elettronico = card. */
      bridge_payment_method: "cash" | "card" | "mixed";
    }
  | { ok: false; error: string };

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

function toMoney(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return round2(n);
}

/**
 * Carta/POS → elettronico; Contanti → contanti; misto → due importi originali.
 */
export function resolveSaleReceiptPayment(
  sale: SalePaymentSource,
): ResolvedSaleReceiptPayment {
  const total = toMoney(sale.total_amount);
  if (total == null) {
    return {
      ok: false,
      error:
        "Importo vendita mancante o non valido: impossibile emettere lo scontrino.",
    };
  }

  const raw = String(sale.payment_method ?? "")
    .toLowerCase()
    .trim();
  const cashAmt = toMoney(sale.cash_amount);
  const cardAmt = toMoney(sale.card_amount);

  if (!raw) {
    return {
      ok: false,
      error:
        "Metodo di pagamento assente sulla vendita: impossibile emettere lo scontrino (nessun default Contanti).",
    };
  }

  if (raw === "cash" || raw === "contanti") {
    if (cashAmt != null && cardAmt != null) {
      const sum = round2(cashAmt + cardAmt);
      if (sum !== total) {
        return {
          ok: false,
          error: `Importi pagamento incoerenti (contanti ${cashAmt.toFixed(2)} + carta ${cardAmt.toFixed(2)} ≠ totale ${total.toFixed(2)}).`,
        };
      }
      if (cardAmt > 0) {
        return {
          ok: false,
          error:
            "Pagamento ambiguo: metodo Contanti ma risulta anche un importo Carta/POS.",
        };
      }
    }
    return {
      ok: true,
      payment_method: "cash",
      bridge_payment_method: "cash",
      label: "Contanti",
      total_amount: total,
      cash_amount: total,
      card_amount: 0,
    };
  }

  if (raw === "card" || raw === "carta" || raw === "pos" || raw === "electronic") {
    if (cashAmt != null && cardAmt != null) {
      const sum = round2(cashAmt + cardAmt);
      if (sum !== total) {
        return {
          ok: false,
          error: `Importi pagamento incoerenti (contanti ${cashAmt.toFixed(2)} + carta ${cardAmt.toFixed(2)} ≠ totale ${total.toFixed(2)}).`,
        };
      }
      if (cashAmt > 0) {
        return {
          ok: false,
          error:
            "Pagamento ambiguo: metodo Carta/POS ma risulta anche un importo Contanti.",
        };
      }
    }
    return {
      ok: true,
      payment_method: "card",
      bridge_payment_method: "card",
      label: "Pagamento elettronico (Carta/POS)",
      total_amount: total,
      cash_amount: 0,
      card_amount: total,
    };
  }

  if (raw === "mixed" || raw === "misto" || raw === "split") {
    if (cashAmt == null || cardAmt == null) {
      return {
        ok: false,
        error:
          "Pagamento misto senza ripartizione Contanti/Carta sulla vendita: impossibile emettere.",
      };
    }
    const sum = round2(cashAmt + cardAmt);
    if (sum !== total) {
      return {
        ok: false,
        error: `Pagamento misto incoerente: ${cashAmt.toFixed(2)} + ${cardAmt.toFixed(2)} ≠ totale ${total.toFixed(2)}.`,
      };
    }
    if (cashAmt <= 0 || cardAmt <= 0) {
      return {
        ok: false,
        error:
          "Pagamento misto richiede entrambi gli importi Contanti e Carta maggiori di zero.",
      };
    }
    return {
      ok: true,
      payment_method: "mixed",
      bridge_payment_method: "mixed",
      label: `Misto · Contanti € ${cashAmt.toFixed(2).replace(".", ",")} + Carta/POS € ${cardAmt.toFixed(2).replace(".", ",")}`,
      total_amount: total,
      cash_amount: cashAmt,
      card_amount: cardAmt,
    };
  }

  return {
    ok: false,
    error: `Metodo di pagamento non riconosciuto («${raw}»): impossibile emettere lo scontrino.`,
  };
}
