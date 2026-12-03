export type TimelineEntryKind =
  | "appointment"
  | "service"
  | "product"
  | "noshow"
  | "spesa";

export type TimelineEntry = {
  id: string;
  kind: TimelineEntryKind;
  date: string;
  title: string;
  detail?: string;
  amount?: number;
};

export type CustomerTimelineInput = {
  appointments: Array<{
    id: number | string;
    start_time?: string | null;
    status?: string | null;
    service_label?: string | null;
  }>;
  saleItems: Array<{
    id?: number | string;
    sale_id?: number | string;
    service_id?: number | string | null;
    product_id?: number | string | null;
    quantity?: number | null;
    price?: number | null;
    sale_date?: string | null;
    label?: string | null;
  }>;
  sales: Array<{
    id: number | string;
    date?: string | null;
    total_amount?: number | null;
  }>;
};

export type BuildCustomerTimelineOptions = {
  limit?: number;
  /**
   * Vista Cassa: solo visite già svolte (status done), con data ≤ oggi.
   * Esclude futuri, cancelled, no-show, in_sala / in corso.
   * Filtro applicato prima del limit. Scheda cliente: lasciare false.
   */
  completedVisitsOnly?: boolean;
  /** Es. appuntamento aperto in Cassa (non deve comparire come visita conclusa). */
  excludeAppointmentId?: number | null;
  /** YYYY-MM-DD — override per test. */
  today?: string;
};

function normStatus(s: string | null | undefined): string {
  return String(s ?? "").toLowerCase();
}

function toYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function entryDate(raw: string | null | undefined): string {
  return String(raw ?? "").slice(0, 10);
}

/** Stati gestionale: visita conclusa = done (esclude scheduled/in_sala/cancelled/no_show). */
function isCompletedVisitStatus(status: string): boolean {
  return status === "done";
}

export function buildCustomerTimeline(
  input: CustomerTimelineInput,
  limitOrOptions: number | BuildCustomerTimelineOptions = 12,
): { entries: TimelineEntry[]; total_spent: number } {
  const opts: BuildCustomerTimelineOptions =
    typeof limitOrOptions === "number"
      ? { limit: limitOrOptions }
      : limitOrOptions ?? {};
  const limit = opts.limit ?? 12;
  const completedVisitsOnly = Boolean(opts.completedVisitsOnly);
  const excludeId =
    opts.excludeAppointmentId != null &&
    Number.isFinite(Number(opts.excludeAppointmentId))
      ? Number(opts.excludeAppointmentId)
      : null;
  const today = opts.today ?? toYmd(new Date());

  const entries: TimelineEntry[] = [];
  let totalSpent = 0;

  for (const s of input.sales) {
    const amt = Number(s.total_amount ?? 0);
    if (Number.isFinite(amt)) totalSpent += amt;
    if (completedVisitsOnly) continue; // Cassa: visite/servizi, non riga spesa aggregata
    const date = entryDate(s.date);
    if (!date) continue;
    entries.push({
      id: `sale-${s.id}`,
      kind: "spesa",
      date,
      title: "Spesa in salone",
      amount: Number.isFinite(amt) ? amt : 0,
    });
  }

  for (const a of input.appointments) {
    const date = entryDate(a.start_time);
    if (!date) continue;
    const status = normStatus(a.status);
    const apptId = Number(a.id);

    if (completedVisitsOnly) {
      if (excludeId != null && apptId === excludeId) continue;
      if (!isCompletedVisitStatus(status)) continue;
      if (date > today) continue; // futuri anche se status anomalo
      entries.push({
        id: `appt-${a.id}`,
        kind: "appointment",
        date,
        title: "Visita",
        detail: a.service_label?.trim() || undefined,
      });
      continue;
    }

    const isNoShow = status === "no_show" || status === "noshow";
    entries.push({
      id: `appt-${a.id}`,
      kind: isNoShow ? "noshow" : "appointment",
      date,
      title: isNoShow ? "No-show" : "Appuntamento",
      detail: a.service_label?.trim() || undefined,
    });
  }

  // Scheda cliente: anche righe vendita. Cassa completedVisitsOnly: solo visite done
  // (i servizi stanno in appointment.service_label), per evitare doppioni con le sale.
  if (!completedVisitsOnly) {
    for (const it of input.saleItems) {
      const date = entryDate(it.sale_date);
      if (!date) continue;
      const isProduct = it.product_id != null;
      const qty = Number(it.quantity ?? 1) || 1;
      const price = Number(it.price ?? 0) || 0;
      entries.push({
        id: `item-${it.id ?? `${it.sale_id}-${isProduct ? "p" : "s"}`}`,
        kind: isProduct ? "product" : "service",
        date,
        title: isProduct ? "Prodotto acquistato" : "Servizio",
        detail: it.label?.trim() || undefined,
        amount: price * qty,
      });
    }
  }

  // Filtro stati già applicato sopra; sort + limit dopo.
  entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  return {
    entries: entries.slice(0, limit),
    total_spent: Math.round(totalSpent * 100) / 100,
  };
}
