/** Etichette scontrino In sala (stati sales.fiscal_status). */
export function todaySaleReceiptLabel(fiscalStatus: string | null | undefined): {
  label: string;
  tone: "ok" | "muted" | "wait" | "error";
} {
  const fs = String(fiscalStatus ?? "").toLowerCase().trim();
  if (fs === "printed") return { label: "Emesso", tone: "ok" };
  if (fs === "not_required") return { label: "Stampa non richiesta", tone: "muted" };
  if (fs === "error") return { label: "Errore di stampa", tone: "error" };
  if (fs === "queued" || fs === "pending") return { label: "In attesa", tone: "wait" };
  return { label: "In attesa", tone: "wait" };
}
