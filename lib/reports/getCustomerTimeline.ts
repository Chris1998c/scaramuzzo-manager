import "server-only";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import {
  buildCustomerTimeline,
  type BuildCustomerTimelineOptions,
} from "@/lib/reports/buildCustomerTimeline";
import { buildCustomerVisitTimeline } from "@/lib/reports/buildCustomerVisitTimeline";
import { collectTimelineCatalogIds } from "@/lib/reports/collectTimelineCatalogIds";

export async function getCustomerTimeline(
  customerId: string,
  salonId: number,
  options?: Pick<
    BuildCustomerTimelineOptions,
    "completedVisitsOnly" | "excludeAppointmentId"
  >,
) {
  const cid = String(customerId ?? "").trim();
  const sid = Number(salonId);
  if (!cid || !Number.isFinite(sid)) {
    return { entries: [], total_spent: 0, days: [] as ReturnType<typeof buildCustomerVisitTimeline>["days"] };
  }

  const completedVisitsOnly = Boolean(options?.completedVisitsOnly);
  const apptSelect = `
        id,
        start_time,
        status,
        services ( name ),
        appointment_services ( services ( name ) )
      `;

  // Cassa: filtra stati/date in query (prima del limit), così le done non spariscono
  // dietro a tanti scheduled futuri.
  let appointmentsQuery = supabaseAdmin
    .from("appointments")
    .select(apptSelect)
    .eq("customer_id", cid)
    .eq("salon_id", sid)
    .order("start_time", { ascending: false })
    .limit(20);

  if (completedVisitsOnly) {
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);
    appointmentsQuery = appointmentsQuery
      .eq("status", "done")
      .lte("start_time", todayEnd.toISOString());
    const excludeId = Number(options?.excludeAppointmentId);
    if (Number.isFinite(excludeId) && excludeId > 0) {
      appointmentsQuery = appointmentsQuery.neq("id", excludeId);
    }
  }

  const [{ data: appointments }, salesRes] = await Promise.all([
    appointmentsQuery,
    supabaseAdmin
      .from("sales")
      .select("id, total_amount, date, payment_method, discount")
      .eq("customer_id", cid)
      .eq("salon_id", sid)
      .order("date", { ascending: false })
      .limit(40),
  ]);

  const sales = salesRes.data ?? [];

  const saleIds = sales
    .map((s) => Number((s as { id?: unknown }).id))
    .filter((id) => Number.isFinite(id) && id > 0);

  let saleItems: Array<Record<string, unknown>> = [];
  if (saleIds.length) {
    const { data: items } = await supabaseAdmin
      .from("sale_items")
      .select(
        "id, sale_id, service_id, product_id, quantity, price, discount, staff_id, staff:staff_id ( name )",
      )
      .in("sale_id", saleIds);
    saleItems = (items ?? []) as Array<Record<string, unknown>>;
  }

  const saleDateById = new Map<number, string>();
  for (const s of sales) {
    const id = Number((s as { id?: unknown }).id);
    const d = String((s as { date?: unknown }).date ?? "").slice(0, 10);
    if (id && d) saleDateById.set(id, d);
  }

  const { serviceIds, productIds } = collectTimelineCatalogIds(saleItems);

  const serviceName = new Map<string, string>();
  const productName = new Map<string, string>();

  const chunkSize = 200;
  for (let i = 0; i < serviceIds.length; i += chunkSize) {
    const chunk = serviceIds.slice(i, i + chunkSize);
    const { data } = await supabaseAdmin.from("services").select("id, name").in("id", chunk);
    for (const s of data ?? []) {
      const name = String((s as { name?: unknown }).name ?? "").trim();
      if (name) serviceName.set(String((s as { id?: unknown }).id), name);
    }
  }
  for (let i = 0; i < productIds.length; i += chunkSize) {
    const chunk = productIds.slice(i, i + chunkSize);
    const { data } = await supabaseAdmin.from("products").select("id, name").in("id", chunk);
    for (const p of data ?? []) {
      const name = String((p as { name?: unknown }).name ?? "").trim();
      if (name) productName.set(String((p as { id?: unknown }).id), name);
    }
  }

  function resolveLabel(it: Record<string, unknown>): string | null {
    const sidRaw = it.service_id != null ? String(it.service_id) : null;
    const pidRaw = it.product_id != null ? String(it.product_id) : null;
    if (pidRaw) return productName.get(pidRaw) ?? null;
    if (sidRaw) return serviceName.get(sidRaw) ?? null;
    return null;
  }

  function resolveStaffName(it: Record<string, unknown>): string | null {
    const raw = it.staff;
    const row = Array.isArray(raw) ? raw[0] : raw;
    const name = String((row as { name?: unknown } | null | undefined)?.name ?? "").trim();
    return name || null;
  }

  const flat = buildCustomerTimeline(
    {
      appointments: (appointments ?? []).map((a) => {
        const header = (a as { services?: { name?: string } | null }).services?.name;
        const lines = (
          a as {
            appointment_services?: Array<{ services?: { name?: string } | null }>;
          }
        ).appointment_services;
        const lineNames = (lines ?? [])
          .map((l) => l.services?.name?.trim())
          .filter((n): n is string => Boolean(n));
        return {
          id: (a as { id?: unknown }).id as number | string,
          start_time: (a as { start_time?: string }).start_time,
          status: (a as { status?: string }).status,
          service_label:
            header?.trim() ||
            (lineNames.length ? lineNames.join(", ") : null),
        };
      }),
      sales: sales.map((s) => ({
        id: (s as { id?: unknown }).id as number | string,
        date: (s as { date?: string }).date,
        total_amount: Number((s as { total_amount?: unknown }).total_amount ?? 0),
      })),
      saleItems: saleItems.map((it) => {
        const saleId = Number(it.sale_id);
        const label = resolveLabel(it);
        return {
          id: it.id as number | string,
          sale_id: it.sale_id as number | string,
          service_id: it.service_id as string | null,
          product_id: it.product_id as string | null,
          quantity: Number(it.quantity ?? 1),
          price: Number(it.price ?? 0),
          sale_date: saleDateById.get(saleId) ?? null,
          // Cassa flat list: mantieni fallback etichetta generica
          label: label ?? (it.product_id != null ? "Prodotto" : "Servizio"),
        };
      }),
    },
    {
      completedVisitsOnly: options?.completedVisitsOnly,
      excludeAppointmentId: options?.excludeAppointmentId,
    },
  );

  // Visite/conti: solo vendite già in DB e collegate al cliente (incluso eventuale
  // storico Go!WEB/Boss già importato). Niente fetch esterni.
  const visits = buildCustomerVisitTimeline({
    sales: sales.map((s) => ({
      id: (s as { id?: unknown }).id as number | string,
      date: (s as { date?: string }).date,
      total_amount:
        (s as { total_amount?: unknown }).total_amount == null
          ? null
          : Number((s as { total_amount?: unknown }).total_amount),
      payment_method: (s as { payment_method?: string | null }).payment_method ?? null,
      discount:
        (s as { discount?: unknown }).discount == null
          ? null
          : Number((s as { discount?: unknown }).discount),
      cash_amount: (s as { cash_amount?: unknown }).cash_amount as number | null | undefined,
      card_amount: (s as { card_amount?: unknown }).card_amount as number | null | undefined,
    })),
    saleItems: saleItems.map((it) => ({
      id: it.id as number | string,
      sale_id: it.sale_id as number | string,
      service_id: it.service_id as string | null,
      product_id: it.product_id as string | null,
      quantity:
        it.quantity == null || it.quantity === ""
          ? null
          : Number(it.quantity),
      price: it.price == null || it.price === "" ? null : Number(it.price),
      discount: it.discount == null || it.discount === "" ? null : Number(it.discount),
      label: resolveLabel(it),
      staff_name: resolveStaffName(it),
    })),
    limit: 40,
  });

  return {
    ...flat,
    // total_spent dalle vendite (stesso del flat)
    days: visits.days,
  };
}
