import "server-only";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import {
  buildCustomerTimeline,
  type BuildCustomerTimelineOptions,
} from "@/lib/reports/buildCustomerTimeline";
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
    return { entries: [], total_spent: 0 };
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

  const [{ data: appointments }, { data: sales }] = await Promise.all([
    appointmentsQuery,
    supabaseAdmin
      .from("sales")
      .select("id, total_amount, date")
      .eq("customer_id", cid)
      .eq("salon_id", sid)
      .order("date", { ascending: false })
      .limit(20),
  ]);

  const saleIds = (sales ?? []).map((s) => Number((s as { id?: unknown }).id)).filter(Boolean);
  let saleItems: Array<Record<string, unknown>> = [];
  if (saleIds.length) {
    const { data: items } = await supabaseAdmin
      .from("sale_items")
      .select("id, sale_id, service_id, product_id, quantity, price")
      .in("sale_id", saleIds);
    saleItems = (items ?? []) as Array<Record<string, unknown>>;
  }

  const saleDateById = new Map<number, string>();
  for (const s of sales ?? []) {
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
      serviceName.set(
        String((s as { id?: unknown }).id),
        String((s as { name?: unknown }).name ?? "Servizio"),
      );
    }
  }
  for (let i = 0; i < productIds.length; i += chunkSize) {
    const chunk = productIds.slice(i, i + chunkSize);
    const { data } = await supabaseAdmin.from("products").select("id, name").in("id", chunk);
    for (const p of data ?? []) {
      productName.set(
        String((p as { id?: unknown }).id),
        String((p as { name?: unknown }).name ?? "Prodotto"),
      );
    }
  }

  return buildCustomerTimeline(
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
      sales: (sales ?? []).map((s) => ({
        id: (s as { id?: unknown }).id as number | string,
        date: (s as { date?: string }).date,
        total_amount: Number((s as { total_amount?: unknown }).total_amount ?? 0),
      })),
      saleItems: saleItems.map((it) => {
        const saleId = Number(it.sale_id);
        const sidRaw = it.service_id != null ? String(it.service_id) : null;
        const pidRaw = it.product_id != null ? String(it.product_id) : null;
        const label = pidRaw
          ? productName.get(pidRaw) ?? "Prodotto"
          : sidRaw
            ? serviceName.get(sidRaw) ?? "Servizio"
            : "Voce";
        return {
          id: it.id as number | string,
          sale_id: it.sale_id as number | string,
          service_id: it.service_id as string | null,
          product_id: it.product_id as string | null,
          quantity: Number(it.quantity ?? 1),
          price: Number(it.price ?? 0),
          sale_date: saleDateById.get(saleId) ?? null,
          label,
        };
      }),
    },
    {
      completedVisitsOnly: options?.completedVisitsOnly,
      excludeAppointmentId: options?.excludeAppointmentId,
    },
  );
}
