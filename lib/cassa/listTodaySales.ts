import type { SupabaseClient } from "@supabase/supabase-js";
import { utcWallBoundsForRomeBusinessDate } from "@/lib/datetime/romeBusinessDate";
import {
  SALES_LEDGER_OPERATION_TYPE,
  SALES_LEDGER_STATUS,
} from "@/lib/reports/ledgerSalesFilter";
import { getOperationalBaselineTs } from "@/lib/ops/operationalBaseline";

export { todaySaleReceiptLabel } from "@/lib/cassa/todaySaleReceiptLabel";

export type TodaySaleRow = {
  id: number;
  date: string;
  total_amount: number;
  payment_method: string | null;
  fiscal_status: string;
  customer_name: string | null;
  appointment_id: number | null;
};

function todayRomeISO(): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Rome",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

function toNum(v: unknown, fb = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fb;
}

function customerDisplayName(c: {
  first_name?: string | null;
  last_name?: string | null;
} | null): string | null {
  if (!c) return null;
  const fn = String(c.first_name ?? "").trim();
  const ln = String(c.last_name ?? "").trim();
  const name = `${fn} ${ln}`.trim();
  return name || null;
}

function appointmentIdFromKey(key: unknown): number | null {
  const s = String(key ?? "").trim();
  const m = /^appointment:(\d+)$/i.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

/** Vendite ledger di oggi (Europe/Rome) per salone — stessa finestra di /api/cassa/report. */
export async function listTodaySalesForSalon(
  supabase: SupabaseClient,
  salonId: number,
): Promise<{ day: string; sales: TodaySaleRow[] }> {
  const day = todayRomeISO();
  const { startUtcWall, endUtcWallExclusive } =
    utcWallBoundsForRomeBusinessDate(day);
  const baselineTs = await getOperationalBaselineTs();

  let salesQuery = supabase
    .from("sales")
    .select(
      "id, date, total_amount, payment_method, fiscal_status, customer_id, idempotency_key",
    )
    .eq("salon_id", salonId)
    .eq("status", SALES_LEDGER_STATUS)
    .eq("operation_type", SALES_LEDGER_OPERATION_TYPE)
    .gte("date", startUtcWall)
    .lt("date", endUtcWallExclusive)
    .order("date", { ascending: false });
  if (baselineTs) salesQuery = salesQuery.gte("date", baselineTs);

  const { data: sales, error: salesErr } = await salesQuery;
  if (salesErr) throw new Error(salesErr.message);

  const rows = Array.isArray(sales) ? sales : [];
  if (rows.length === 0) return { day, sales: [] };

  const saleIds = rows
    .map((s) => Number((s as { id?: unknown }).id))
    .filter((id) => Number.isFinite(id) && id > 0);

  const customerIds = [
    ...new Set(
      rows
        .map((s) => String((s as { customer_id?: unknown }).customer_id ?? "").trim())
        .filter(Boolean),
    ),
  ];

  const customerById = new Map<
    string,
    { first_name?: string | null; last_name?: string | null }
  >();
  if (customerIds.length) {
    const { data: customers, error: custErr } = await supabase
      .from("customers")
      .select("id, first_name, last_name")
      .in("id", customerIds);
    if (custErr) throw new Error(custErr.message);
    for (const c of Array.isArray(customers) ? customers : []) {
      const id = String((c as { id?: unknown }).id ?? "");
      if (id) customerById.set(id, c as { first_name?: string | null; last_name?: string | null });
    }
  }

  const appointmentBySaleId = new Map<number, number>();
  if (saleIds.length) {
    const { data: appts, error: apptErr } = await supabase
      .from("appointments")
      .select("id, sale_id")
      .in("sale_id", saleIds);
    if (apptErr) throw new Error(apptErr.message);
    for (const a of Array.isArray(appts) ? appts : []) {
      const saleId = Number((a as { sale_id?: unknown }).sale_id);
      const apptId = Number((a as { id?: unknown }).id);
      if (Number.isFinite(saleId) && saleId > 0 && Number.isFinite(apptId) && apptId > 0) {
        appointmentBySaleId.set(Math.trunc(saleId), Math.trunc(apptId));
      }
    }
  }

  const out: TodaySaleRow[] = rows.map((raw) => {
    const s = raw as {
      id?: unknown;
      date?: unknown;
      total_amount?: unknown;
      payment_method?: unknown;
      fiscal_status?: unknown;
      customer_id?: unknown;
      idempotency_key?: unknown;
    };
    const id = Math.trunc(Number(s.id));
    const fromAppt = appointmentBySaleId.get(id) ?? null;
    const fromKey = appointmentIdFromKey(s.idempotency_key);
    const cid = String(s.customer_id ?? "").trim();
    const fs = String(s.fiscal_status ?? "").trim() || "pending";
    return {
      id,
      date: String(s.date ?? ""),
      total_amount: toNum(s.total_amount, 0),
      payment_method:
        s.payment_method != null ? String(s.payment_method) : null,
      fiscal_status: fs,
      customer_name: customerDisplayName(customerById.get(cid) ?? null),
      appointment_id: fromAppt ?? fromKey,
    };
  });

  return { day, sales: out };
}
