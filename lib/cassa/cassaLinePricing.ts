/** Pricing helpers for Cassa line editor (unit price + €/% discount). */

export type CassaDiscountMode = "eur" | "pct";

export const roundCents = (n: number): number =>
  Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** Accepts "10,35" / "10.35" / "1.234,56" / " 10,35 € ". Returns null if empty/invalid. */
export function parseMoneyInput(raw: string): number | null {
  const normalized = normalizeEuDecimal(String(raw ?? ""));
  if (normalized === "") return null;
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

function normalizeEuDecimal(raw: string): string {
  const s = raw.trim().replace(/\s/g, "").replace(/€/g, "");
  if (!s) return "";
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    if (lastComma > lastDot) {
      // 1.234,56
      return s.replace(/\./g, "").replace(",", ".");
    }
    // 1,234.56
    return s.replace(/,/g, "");
  }
  if (lastComma >= 0) return s.replace(",", ".");
  return s;
}

export function lineGross(unitPrice: number, qty: number): number {
  return roundCents(Math.max(0, unitPrice) * Math.max(1, Math.trunc(qty)));
}

export function discountEurFromPct(
  unitPrice: number,
  qty: number,
  pct: number,
): number {
  const gross = lineGross(unitPrice, qty);
  const p = Math.min(100, Math.max(0, pct));
  return roundCents(gross * (p / 100));
}

export function clampDiscountEur(unitPrice: number, qty: number, discountEur: number): number {
  const gross = lineGross(unitPrice, qty);
  return roundCents(Math.min(Math.max(0, discountEur), gross));
}

export function lineNet(unitPrice: number, qty: number, discountEur: number): number {
  return roundCents(
    Math.max(0, lineGross(unitPrice, qty) - clampDiscountEur(unitPrice, qty, discountEur)),
  );
}

/**
 * Effective line discount in €.
 * - mode eur → discountEur
 * - mode pct → recomputed from pct (unless overrideEur is set)
 */
export function effectiveLineDiscountEur(args: {
  unitPrice: number;
  qty: number;
  mode: CassaDiscountMode;
  discountEur: number;
  discountPct: number;
}): number {
  if (args.mode === "pct") {
    return discountEurFromPct(args.unitPrice, args.qty, args.discountPct);
  }
  return clampDiscountEur(args.unitPrice, args.qty, args.discountEur);
}

/** Server close: listino + override unitario + sconto € (prevale) o %. */
export function resolveSaleLineAmounts(args: {
  catalogPrice: number;
  unitPriceOverride: number | null;
  qty: number;
  discountEur: number | null;
  discountPct: number;
}): { unitPrice: number; gross: number; lineDisc: number; net: number } {
  const unitPrice =
    args.unitPriceOverride != null && Number.isFinite(args.unitPriceOverride)
      ? roundCents(Math.max(0, args.unitPriceOverride))
      : roundCents(Math.max(0, args.catalogPrice));
  const gross = lineGross(unitPrice, args.qty);
  const lineDisc =
    args.discountEur != null
      ? clampDiscountEur(unitPrice, args.qty, args.discountEur)
      : discountEurFromPct(unitPrice, args.qty, args.discountPct);
  return {
    unitPrice,
    gross,
    lineDisc,
    net: roundCents(Math.max(0, gross - lineDisc)),
  };
}

/** Sconto cassa globale: % sul subtotale → importo €. */
export function cashDiscountEurFromPct(subtotal: number, pct: number): number {
  const base = Math.max(0, subtotal);
  const p = Math.min(100, Math.max(0, pct));
  return roundCents(base * (p / 100));
}

export function cashTotalAfterDiscount(subtotal: number, discountEur: number): number {
  const base = Math.max(0, subtotal);
  const disc = roundCents(Math.min(Math.max(0, discountEur), base));
  return roundCents(Math.max(0, base - disc));
}
