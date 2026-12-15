// app/api/cassa/close/route.ts
import { NextResponse } from "next/server";
import { createServerSupabase } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { checkPrintBridgeReachable } from "@/lib/printBridgeHealth";
import {
  epsonFiscalPeriodInactiveResponse,
  EPSON_STATUS_UNVERIFIABLE_MESSAGE,
} from "@/lib/fiscal/epsonFiscalPeriod";
import {
  epsonPeriodBlocksFiscalPrint,
  probeEpsonFiscalPeriodViaBridge,
} from "@/lib/fiscal/probeEpsonFiscalPeriod";
import { getUserAccess } from "@/lib/getUserAccess";
import { mapCassaStockRpcError } from "@/lib/cassa/cassaStockError";
import { appointmentCheckoutIdempotencyKey } from "@/lib/cassa/appointmentCheckoutIdempotency";
import { resolveSaleLineAmounts, roundCents } from "@/lib/cassa/cassaLinePricing";
import { allocateSaleGlobalDiscount } from "@/lib/reports/allocateSaleGlobalDiscount";
import { fetchActiveStaffIdsForSalon } from "@/lib/staffForSalon";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type PaymentMethod = "cash" | "card";
type LineKind = "service" | "product";

type CloseLineInput = {
  kind: LineKind;
  id: number;
  qty: number;
  discount?: number; // % (0-100) per riga (legacy / compat)
  /** Sconto riga in €; se presente prevale su `discount` %. */
  discount_eur?: number;
  /** Override prezzo unitario vendita; se assente usa listino. */
  unit_price?: number;
  staff_id?: number | null;
};

type NormalizedCloseLine = {
  kind: LineKind;
  id: number;
  qty: number;
  discountPct: number;
  discountEur: number | null;
  unitPriceOverride: number | null;
  /** Da payload client; risoluzione finale avviene più sotto. */
  staff_id: number | null;
};

type AppointmentServiceLine = {
  id: number;
  service_id: number;
  staff_id: number | null;
};

type CloseBody = {
  appointment_id?: number;
  salon_id?: number; // vendita senza appuntamento
  payment_method: PaymentMethod;
  global_discount?: number; // % (0-100) sul subtotale già scontato per riga
  idempotency_key?: string;
  lines?: CloseLineInput[];
  items?: CloseLineInput[]; // compat
  /** Ignorato dal server: la stampa fiscale segue `cash_sessions.printer_enabled` della sessione aperta. */
  printer_enabled?: boolean;
};

/* =======================
   Utils
======================= */

const toNumber = (x: unknown, fb = 0) => {
  const n = typeof x === "number" ? x : Number(x);
  return Number.isFinite(n) ? Number(n) : fb;
};

const toInt = (x: unknown, fb = NaN) => {
  const n = typeof x === "number" ? x : Number(x);
  return Number.isFinite(n) ? Math.trunc(n) : fb;
};

const clamp = (n: number, min: number, max: number) =>
  Math.min(max, Math.max(min, n));

const round2 = (n: number) => roundCents(n);

const errMsg = (e: unknown) => {
  if (!e) return "unknown";
  if (typeof e === "string") return e;
  if (typeof e === "object" && "message" in e) {
    return String((e as { message?: unknown }).message);
  }
  try {
    return JSON.stringify(e);
  } catch {
    return "unknown";
  }
};

/** RPC può restituire bigint → NextResponse.json non serializza BigInt (500 HTML). */
function coerceRpcBigintField(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === "bigint") return Number(v);
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function coerceRpcCloseSale(row: unknown): {
  saleId: number | null;
  fiscalPrintJobId: number | null;
  reusedSale: boolean;
} {
  if (!row || typeof row !== "object") {
    return { saleId: null, fiscalPrintJobId: null, reusedSale: false };
  }
  const r = row as {
    sale_id?: unknown;
    fiscal_print_job_id?: unknown;
    reused_sale?: unknown;
  };
  return {
    saleId: coerceRpcBigintField(r.sale_id),
    fiscalPrintJobId: coerceRpcBigintField(r.fiscal_print_job_id),
    reusedSale: r.reused_sale === true,
  };
}

function normalizeOptionalStaffId(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = toInt(v, NaN);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeLines(body: CloseBody): NormalizedCloseLine[] {
  const raw =
    (Array.isArray(body.lines) && body.lines.length
      ? body.lines
      : Array.isArray(body.items) && body.items.length
        ? body.items
        : []) ?? [];

  return raw
    .map((l) => {
      const discountEurRaw =
        l?.discount_eur === undefined || l?.discount_eur === null
          ? NaN
          : toNumber(l.discount_eur, NaN);
      const hasDiscountEur = Number.isFinite(discountEurRaw) && discountEurRaw >= 0;
      const unitPriceRaw =
        l?.unit_price === undefined || l?.unit_price === null
          ? NaN
          : toNumber(l.unit_price, NaN);
      const hasUnitPrice = Number.isFinite(unitPriceRaw) && unitPriceRaw >= 0;
      return {
        kind: l?.kind,
        id: toInt(l?.id, NaN),
        qty: Math.floor(toNumber(l?.qty, NaN)),
        discountPct: clamp(toNumber(l?.discount ?? 0, 0), 0, 100),
        discountEur: hasDiscountEur ? round2(discountEurRaw) : null,
        unitPriceOverride: hasUnitPrice ? round2(unitPriceRaw) : null,
        staff_id: normalizeOptionalStaffId(l?.staff_id),
      };
    })
    .filter(
      (l) =>
        (l.kind === "service" || l.kind === "product") &&
        Number.isFinite(l.id) &&
        l.id > 0 &&
        Number.isFinite(l.qty) &&
        l.qty > 0
    ) as NormalizedCloseLine[];
}

/** Staff operativo su riga servizio da appointment_services (match per service_id). */
function resolveServiceLineStaffId(
  serviceId: number,
  payloadStaffId: number | null,
  appointmentHeaderStaffId: number | null,
  appointmentServiceLines: AppointmentServiceLine[],
): number | null {
  if (payloadStaffId != null) return payloadStaffId;

  const matches = appointmentServiceLines.filter((l) => l.service_id === serviceId);
  if (matches.length === 0) return appointmentHeaderStaffId;

  if (matches.length === 1) {
    return matches[0].staff_id ?? appointmentHeaderStaffId;
  }

  const distinctStaff = new Set<number>();
  for (const m of matches) {
    if (m.staff_id != null && m.staff_id > 0) distinctStaff.add(m.staff_id);
  }
  if (distinctStaff.size === 1) return [...distinctStaff][0]!;
  return appointmentHeaderStaffId;
}

/** staff_id per ogni riga vendita (ordine allineato a computedItems). */
function resolveStaffIdPerSaleLine(
  computedItems: ComputedSaleLine[],
  ctx: {
    appointmentId: number | null;
    appointmentHeaderStaffId: number | null;
    appointmentServiceLines: AppointmentServiceLine[];
    operatorStaffId: number | null;
  },
): Array<number | null> {
  let firstServiceStaffId: number | null = null;
  const out: Array<number | null> = [];

  for (const item of computedItems) {
    if (item.kind === "service") {
      let staffId: number | null;
      if (ctx.appointmentId) {
        staffId = resolveServiceLineStaffId(
          item.id,
          item.staff_id,
          ctx.appointmentHeaderStaffId,
          ctx.appointmentServiceLines,
        );
      } else {
        staffId = item.staff_id ?? ctx.operatorStaffId ?? null;
      }
      out.push(staffId);
      if (firstServiceStaffId == null && staffId != null) {
        firstServiceStaffId = staffId;
      }
      continue;
    }

    if (item.staff_id != null) {
      out.push(item.staff_id);
      continue;
    }

    if (ctx.appointmentId) {
      out.push(firstServiceStaffId ?? ctx.appointmentHeaderStaffId ?? null);
    } else {
      out.push(ctx.operatorStaffId ?? null);
    }
  }

  return out;
}

type FiscalProfileForJob = {
  printer_model?: string;
  printer_serial?: string;
  legal_name?: string;
  vat_number?: string;
};

type FiscalSaleReceiptLine = {
  type: LineKind;
  name: string;
  quantity: number;
  unit_price: number;
  total: number;
  department: number;
  vat_rate: number;
};

const DEFAULT_VAT_RATE = 22;

function normalizeVatRate(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_VAT_RATE;
}

type ComputedSaleLine = NormalizedCloseLine & {
  unitPrice: number;
  lineDisc: number;
  net: number;
  vatRate: number;
};

/** Righe scontrino fiscale: totali allineati a `finalTotal` ripartendo lo sconto globale sulle righe già nette per sconto di riga. */
function buildFiscalSaleReceiptLines(args: {
  computedItems: ComputedSaleLine[];
  subtotal: number;
  globalDiscountAmount: number;
  finalTotal: number;
  serviceNameById: Map<number, string>;
  productNameById: Map<number, string>;
}): FiscalSaleReceiptLine[] {
  const { computedItems, globalDiscountAmount, finalTotal } = args;
  if (!computedItems.length) return [];

  const allocated = allocateSaleGlobalDiscount({
    lines: computedItems.map((c, index) => ({
      price: c.unitPrice,
      quantity: c.qty,
      lineDiscount: c.lineDisc,
      lineId: index,
    })),
    saleTotal: finalTotal,
    explicitGlobal: globalDiscountAmount,
  });

  // Quota globale già esclusa da lineTotalGross: niente secondo sconto sul payload bridge.
  return computedItems.map((c, i) => {
    const qty = c.qty;
    const total = allocated.lines[i]?.lineTotalGross ?? 0;
    const unit_price = qty > 0 ? round2(total / qty) : round2(total);
    const fallback = c.kind === "service" ? "SERVIZIO" : "PRODOTTO";
    const raw =
      (c.kind === "service"
        ? args.serviceNameById.get(c.id)
        : args.productNameById.get(c.id)) ?? "";
    const name =
      typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : fallback;

    return {
      type: c.kind,
      name,
      quantity: qty,
      unit_price,
      total,
      department: 1,
      vat_rate: normalizeVatRate(c.vatRate),
    };
  });
}

/* =======================
   Handler
======================= */

export async function POST(req: Request) {
  try {
    const supabase = await createServerSupabase();

    // 1) AUTH
    const { data: authData, error: authErr } = await supabase.auth.getUser();
    if (authErr || !authData?.user) {
      return NextResponse.json({ error: "Non autenticato" }, { status: 401 });
    }

    const userId = authData.user.id;
    const access = await getUserAccess();
    const role = access.role;

    if (!["reception", "coordinator", "magazzino"].includes(role)) {
      return NextResponse.json({ error: "Non autorizzato" }, { status: 403 });
    }

    // 2) BODY
    let body: CloseBody;
    try {
      body = (await req.json()) as CloseBody;
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const hasAppointmentId = Number.isFinite(toNumber(body.appointment_id, NaN));
    const hasSalonIdInBody = Number.isFinite(toNumber(body.salon_id, NaN));

    // richiedi almeno appointment_id o salon_id
    if (!hasAppointmentId && !hasSalonIdInBody) {
      return NextResponse.json(
        { error: "Devi specificare appointment_id o salon_id" },
        { status: 400 }
      );
    }

    const paymentMethod = body.payment_method;
    if (paymentMethod !== "cash" && paymentMethod !== "card") {
      return NextResponse.json(
        { error: "Metodo di pagamento non valido" },
        { status: 400 }
      );
    }

    const lines = normalizeLines(body);
    if (!lines.length) {
      return NextResponse.json(
        { error: "Nessun servizio o prodotto selezionato" },
        { status: 400 }
      );
    }

    const MAX_LINES = 100;
    const MAX_QTY_PER_LINE = 50;

    if (lines.length > MAX_LINES) {
      return NextResponse.json(
        { error: `Troppe righe in cassa (max ${MAX_LINES})` },
        { status: 400 }
      );
    }

    if (lines.some((l) => l.qty > MAX_QTY_PER_LINE)) {
      return NextResponse.json(
        { error: `Quantità per riga troppo alta (max ${MAX_QTY_PER_LINE})` },
        { status: 400 }
      );
    }

    const globalDiscountPct = clamp(
      toNumber(body.global_discount ?? 0, 0),
      0,
      100
    );
    const headerIdempotencyKey = req.headers.get("idempotency-key");
    const rawIdempotencyKey =
      typeof body.idempotency_key === "string"
        ? body.idempotency_key
        : headerIdempotencyKey;
    const idempotencyKey = rawIdempotencyKey?.trim()
      ? rawIdempotencyKey.trim()
      : null;

    // 3) DETERMINO SALONE / STAFF / CUSTOMER
    let salonId: number | null = null;
    let appointmentHeaderStaffId: number | null = null;
    let customerId: string | null = null;
    let appointmentId: number | null = null;
    let existingAppointmentSaleId: number | null = null;
    let appointmentServiceLines: AppointmentServiceLine[] = [];
    const operatorStaffId = normalizeOptionalStaffId(access.staffId);

    if (hasAppointmentId) {
      appointmentId = toInt(body.appointment_id, NaN);

      const { data: appt, error: apptErr } = await supabaseAdmin
        .from("appointments")
        .select("id, salon_id, customer_id, staff_id, status, sale_id")
        .eq("id", appointmentId)
        .maybeSingle();

      if (apptErr || !appt) {
        return NextResponse.json(
          { error: "Appuntamento non trovato" },
          { status: 404 }
        );
      }

      existingAppointmentSaleId = coerceRpcBigintField(
        (appt as { sale_id?: unknown }).sale_id,
      );
      const apptStatus = String((appt as { status?: unknown }).status ?? "");

      if (apptStatus === "cancelled") {
        return NextResponse.json(
          { error: "Impossibile chiudere in cassa un appuntamento cancellato" },
          { status: 400 }
        );
      }

      // Replay: sale_id già presente → risposta idempotente dopo authz (niente nuova RPC).
      // Nuovo checkout solo da in_sala; race concorrente chiusa in close_sale_atomic.
      if (existingAppointmentSaleId == null) {
        if (apptStatus === "done") {
          return NextResponse.json(
            { error: "Appuntamento già chiuso" },
            { status: 400 }
          );
        }

        if (apptStatus !== "in_sala") {
          return NextResponse.json(
            { error: "Appuntamento non in sala: chiusura cassa non consentita" },
            { status: 400 }
          );
        }
      }

      const requestedSalonId = hasSalonIdInBody
        ? toInt(body.salon_id, NaN)
        : null;

      salonId = toInt((appt as { salon_id?: unknown }).salon_id, NaN);
      appointmentHeaderStaffId = normalizeOptionalStaffId(
        (appt as { staff_id?: unknown }).staff_id,
      );
      customerId =
        ((appt as { customer_id?: unknown }).customer_id as string | null) ?? null;

      const { data: apptSvcRows, error: apptSvcErr } = await supabaseAdmin
        .from("appointment_services")
        .select("id, service_id, staff_id")
        .eq("appointment_id", appointmentId);

      if (apptSvcErr) {
        return NextResponse.json(
          { error: "Errore caricamento righe appuntamento" },
          { status: 500 },
        );
      }

      appointmentServiceLines = (apptSvcRows ?? [])
        .map((row: Record<string, unknown>) => ({
          id: toInt(row.id, NaN),
          service_id: toInt(row.service_id, NaN),
          staff_id: normalizeOptionalStaffId(row.staff_id),
        }))
        .filter(
          (row): row is AppointmentServiceLine =>
            Number.isFinite(row.id) &&
            row.id > 0 &&
            Number.isFinite(row.service_id) &&
            row.service_id > 0,
        );

      if (requestedSalonId && salonId && requestedSalonId !== salonId) {
        return NextResponse.json(
          { error: "salon_id non coerente con l'appuntamento" },
          { status: 400 }
        );
      }
    } else {
      salonId = Number.isFinite(toNumber(body.salon_id, NaN))
        ? toInt(body.salon_id, NaN)
        : null;
    }

    if (!salonId || !Number.isFinite(salonId) || salonId <= 0) {
      return NextResponse.json(
        { error: "salon_id mancante/invalid" },
        { status: 400 }
      );
    }

    // 4) AUTHZ SALONE
    if (role === "reception") {
      const mySalonId = access.staffSalonId;

      if (!mySalonId) {
        return NextResponse.json(
          { error: "Reception senza staff.salon_id associato" },
          { status: 403 }
        );
      }

      if (salonId !== mySalonId) {
        return NextResponse.json(
          { error: "salon_id non consentito per questo utente" },
          { status: 403 }
        );
      }
    } else {
      if (!access.allowedSalonIds.includes(salonId)) {
        return NextResponse.json(
          { error: "salon_id non consentito per questo utente" },
          { status: 403 }
        );
      }
    }

    if (appointmentId != null && existingAppointmentSaleId != null) {
      const { data: existingJob, error: jobErr } = await supabaseAdmin
        .from("fiscal_print_jobs")
        .select("id")
        .eq("kind", "sale_receipt")
        .eq("sale_id", existingAppointmentSaleId)
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (jobErr) {
        return NextResponse.json(
          { error: "Errore lettura job fiscale esistente" },
          { status: 500 },
        );
      }

      const fiscalPrintJobId = coerceRpcBigintField(
        (existingJob as { id?: unknown } | null)?.id,
      );

      // Chiudi bozza cloud anche su replay (impedisce PUT tardivi dopo vendita).
      await supabaseAdmin
        .from("cassa_checkout_drafts")
        .delete()
        .eq("salon_id", salonId)
        .eq("appointment_id", appointmentId);

      return NextResponse.json({
        success: true,
        ok: true,
        sale_id: existingAppointmentSaleId,
        ...(fiscalPrintJobId != null
          ? { fiscal_print_job_id: fiscalPrintJobId }
          : {}),
        idempotent_replay: true as const,
      });
    }

    // 5) CASSA APERTA
    const { data: activeSession, error: sessionErr } = await supabaseAdmin
      .from("cash_sessions")
      .select("id, session_date, opened_at, printer_enabled")
      .eq("salon_id", salonId)
      .is("closed_at", null)
      .order("opened_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (sessionErr) {
      return NextResponse.json(
        { error: "Errore controllo sessione cassa" },
        { status: 500 }
      );
    }

    if (!activeSession) {
      return NextResponse.json(
        { error: "Cassa chiusa. Aprire la cassa prima di procedere." },
        { status: 400 }
      );
    }

    const cashSessionRaw = (activeSession as { id?: unknown }).id;
    const cashSessionId =
      typeof cashSessionRaw === "bigint"
        ? Number(cashSessionRaw)
        : typeof cashSessionRaw === "number"
          ? Math.trunc(cashSessionRaw)
          : toInt(cashSessionRaw, NaN);
    if (!Number.isFinite(cashSessionId) || cashSessionId <= 0) {
      return NextResponse.json(
        { error: "Sessione cassa senza id valido" },
        { status: 500 }
      );
    }

    const printerEnabled = Boolean(
      (activeSession as { printer_enabled?: unknown }).printer_enabled
    );

    const bridge = await checkPrintBridgeReachable();
    const printBridgeReachable = bridge.ok;
    let printBridgeWarning = bridge.ok ? undefined : bridge.error;

    // Stampante attiva: verifica periodo fiscale Epson prima di qualsiasi incasso/job.
    // Nessuna Z automatica — se inattivo guida alla chiusura sull’Epson (anche Boss).
    let epsonFiscalPeriod: "active" | "inactive" | "unverifiable" | "skipped" =
      "skipped";
    if (printerEnabled) {
      // Gate Epson solo Roma (salon_id=1); altre sedi invariate.
      const epsonProbe = await probeEpsonFiscalPeriodViaBridge(salonId);
      epsonFiscalPeriod = epsonProbe.kind;
      if (epsonPeriodBlocksFiscalPrint(epsonProbe)) {
        return NextResponse.json(epsonFiscalPeriodInactiveResponse(epsonProbe), {
          status: 409,
        });
      }
      if (epsonProbe.kind === "unverifiable") {
        printBridgeWarning = printBridgeWarning
          ? `${printBridgeWarning}; ${EPSON_STATUS_UNVERIFIABLE_MESSAGE}`
          : EPSON_STATUS_UNVERIFIABLE_MESSAGE;
      }
    }

    const { data: profile, error: profErr } = await supabaseAdmin.rpc(
      "get_fiscal_profile",
      {
        p_salon_id: salonId,
        p_on_date: new Date().toISOString().slice(0, 10),
      }
    );
    const fiscalProfileForJob: FiscalProfileForJob | null =
      !profErr && profile?.length
        ? (profile[0] as FiscalProfileForJob)
        : null;

    if (printerEnabled && !fiscalProfileForJob) {
      return NextResponse.json(
        {
          error:
            "Profilo fiscale non trovato per questo salone. Impossibile stampare.",
        },
        { status: 400 }
      );
    }

    // 6) PREZZI SERVER-SIDE
    const serviceIds = [
      ...new Set(lines.filter((l) => l.kind === "service").map((l) => l.id)),
    ];
    const productIds = [
      ...new Set(lines.filter((l) => l.kind === "product").map((l) => l.id)),
    ];

    type ServiceCatalogRow = {
      id: number;
      name?: unknown;
      active?: boolean | null;
      visible_in_cash?: boolean | null;
      vat_rate?: unknown;
    };

    type ProductCatalogRow = {
      id: number;
      price?: unknown;
      name?: unknown;
      active?: boolean | null;
      vat_rate?: unknown;
    };

    const [spRes, svcRes, prodRes] = await Promise.all([
      serviceIds.length
        ? supabaseAdmin
            .from("service_prices")
            .select("service_id, price")
            .eq("salon_id", salonId)
            .in("service_id", serviceIds)
        : Promise.resolve({ data: [], error: null } as const),
      serviceIds.length
        ? supabaseAdmin
            .from("services")
            .select("id, name, active, visible_in_cash, vat_rate")
            .in("id", serviceIds)
        : Promise.resolve({ data: [], error: null } as const),
      productIds.length
        ? supabaseAdmin
            .from("products")
            .select("id, price, name, active, vat_rate")
            .in("id", productIds)
        : Promise.resolve({ data: [], error: null } as const),
    ]);

    if (spRes.error || svcRes.error || prodRes.error) {
      return NextResponse.json(
        { error: "Errore nel caricamento catalogo cassa" },
        { status: 500 }
      );
    }

    const svcRows = (svcRes.data ?? []) as ServiceCatalogRow[];
    const svcById = new Map<number, ServiceCatalogRow>(
      svcRows.map((r) => [Number(r.id), r]),
    );

    const serviceVatById = new Map<number, number>();
    const serviceNameById = new Map<number, string>();

    for (const id of serviceIds) {
      const row = svcById.get(id);
      if (!row) {
        return NextResponse.json(
          { error: `Servizio non trovato (id ${id}).` },
          { status: 400 },
        );
      }
      if (row.active === false) {
        return NextResponse.json(
          { error: `Servizio non attivo (id ${id}).` },
          { status: 400 },
        );
      }
      if (row.visible_in_cash === false) {
        return NextResponse.json(
          { error: `Servizio non visibile in cassa (id ${id}).` },
          { status: 400 },
        );
      }
      serviceVatById.set(id, normalizeVatRate(row.vat_rate));
      serviceNameById.set(
        id,
        typeof row.name === "string" ? row.name : "",
      );
    }

    const servicePriceMap = new Map<number, number>(
      (spRes.data ?? []).map((r: { service_id: number; price: unknown }) => [
        Number(r.service_id),
        Number(r.price),
      ]),
    );

    if (serviceIds.length) {
      const missing = serviceIds.filter((id) => !servicePriceMap.has(id));
      if (missing.length) {
        return NextResponse.json(
          {
            error: `Prezzo mancante in service_prices per questo salone (servizio/i: ${missing.join(", ")})`,
          },
          { status: 400 },
        );
      }
    }

    const prodRows = (prodRes.data ?? []) as ProductCatalogRow[];
    const prodById = new Map<number, ProductCatalogRow>(
      prodRows.map((p) => [Number(p.id), p]),
    );

    const prodMap = new Map<number, number>();
    const productVatById = new Map<number, number>();
    const productNameById = new Map<number, string>();

    for (const id of productIds) {
      const row = prodById.get(id);
      if (!row) {
        return NextResponse.json(
          { error: `Prodotto non trovato (id ${id}).` },
          { status: 400 },
        );
      }
      if (row.active === false) {
        return NextResponse.json(
          { error: `Prodotto non attivo (id ${id}).` },
          { status: 400 },
        );
      }
      const rawPrice = row.price;
      if (rawPrice === null || rawPrice === undefined) {
        return NextResponse.json(
          { error: `Prezzo mancante per questo prodotto (id ${id}).` },
          { status: 400 },
        );
      }
      const price = Number(rawPrice);
      if (!Number.isFinite(price)) {
        return NextResponse.json(
          { error: `Prezzo non valido per questo prodotto (id ${id}).` },
          { status: 400 },
        );
      }
      prodMap.set(id, price);
      productVatById.set(id, normalizeVatRate(row.vat_rate));
      productNameById.set(
        id,
        typeof row.name === "string" ? row.name : "",
      );
    }

    // 7) TOTALI (listino obbligatorio come riferimento; unit_price client = override vendita)
    let subtotal = 0;
    let totalDiscount = 0;

    const computedItems: ComputedSaleLine[] = lines.map((l) => {
      const catalogUnit =
        l.kind === "service" ? servicePriceMap.get(l.id) : prodMap.get(l.id);
      const catalogPrice = toNumber(catalogUnit, NaN);

      if (!Number.isFinite(catalogPrice)) {
        throw new Error(`${l.kind} ID ${l.id} senza prezzo valido`);
      }

      const amounts = resolveSaleLineAmounts({
        catalogPrice,
        unitPriceOverride: l.unitPriceOverride,
        qty: l.qty,
        discountEur: l.discountEur,
        discountPct: l.discountPct,
      });

      subtotal = round2(subtotal + amounts.net);
      totalDiscount = round2(totalDiscount + amounts.lineDisc);

      const vatRate =
        l.kind === "service"
          ? (serviceVatById.get(l.id) ?? DEFAULT_VAT_RATE)
          : (productVatById.get(l.id) ?? DEFAULT_VAT_RATE);

      return {
        ...l,
        unitPrice: amounts.unitPrice,
        lineDisc: amounts.lineDisc,
        net: amounts.net,
        vatRate,
      };
    });

    const globalDiscountAmount = round2(subtotal * (globalDiscountPct / 100));
    const finalTotal = round2(Math.max(0, subtotal - globalDiscountAmount));
    totalDiscount = round2(totalDiscount + globalDiscountAmount);

    const fiscalLines = buildFiscalSaleReceiptLines({
      computedItems,
      subtotal,
      globalDiscountAmount,
      finalTotal,
      serviceNameById,
      productNameById,
    });

    const fiscalEnabled = printerEnabled && fiscalProfileForJob != null;
    const fiscalPayload = fiscalEnabled
      ? {
          total_amount: finalTotal,
          payment_method: paymentMethod,
          legal_name: fiscalProfileForJob.legal_name,
          vat_number: fiscalProfileForJob.vat_number,
          printer_model: fiscalProfileForJob.printer_model,
          printer_serial: fiscalProfileForJob.printer_serial,
          requested_at: new Date().toISOString(),
          items: fiscalLines,
        }
      : null;

    // 7.5) GUARDIA MINIMA ANTI-DOPPIO INVIO (solo vendite senza appuntamento)
    if (!appointmentId) {
      const now = new Date();
      const fiveSecondsAgo = new Date(now.getTime() - 5_000).toISOString();

      const { data: recentSales, error: dupErr } = await supabaseAdmin
        .from("sales")
        .select("id")
        .eq("salon_id", salonId)
        .eq("payment_method", paymentMethod)
        .eq("total_amount", finalTotal)
        .gte("date", fiveSecondsAgo)
        .limit(1);

      if (dupErr) {
        return NextResponse.json(
          { error: "Errore controllo doppia vendita", details: dupErr.message },
          { status: 500 }
        );
      }

      if (recentSales && recentSales.length > 0) {
        return NextResponse.json(
          {
            error: "Possibile doppio invio: vendita identica già registrata negli ultimi secondi",
          },
          { status: 409 }
        );
      }
    }

    // 8) CHIUSURA ATOMICA VIA RPC (vendita + job fiscale + stock + appointment)
    const staffIdPerLine = resolveStaffIdPerSaleLine(computedItems, {
      appointmentId,
      appointmentHeaderStaffId,
      appointmentServiceLines,
      operatorStaffId,
    });

    const payloadStaffIds = [
      ...new Set(
        lines
          .map((l) => l.staff_id)
          .filter((id): id is number => id != null && id > 0),
      ),
    ];
    if (payloadStaffIds.length) {
      const allowedStaffIds = await fetchActiveStaffIdsForSalon(
        supabaseAdmin,
        salonId,
      );
      const allowed = new Set(allowedStaffIds);
      const invalid = payloadStaffIds.filter((id) => !allowed.has(id));
      if (invalid.length) {
        return NextResponse.json(
          {
            error:
              "Il collaboratore selezionato non è disponibile per questo salone.",
          },
          { status: 403 },
        );
      }
    }

    const pItems = computedItems.map((l, index) => ({
      kind: l.kind,
      ref_id: l.id,
      staff_id: staffIdPerLine[index] ?? null,
      quantity: l.qty,
      price: l.unitPrice,
      discount: l.lineDisc,
    }));

    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc(
      "close_sale_atomic",
      {
        p_salon_id: salonId,
        p_customer_id: customerId,
        p_total_amount: finalTotal,
        p_payment_method: paymentMethod,
        p_discount: totalDiscount,
        p_items: pItems,
        p_cash_session_id: cashSessionId,
        p_appointment_id: appointmentId ?? null,
        p_idempotency_key: appointmentId
          ? appointmentCheckoutIdempotencyKey(appointmentId)
          : idempotencyKey,
        p_created_by: userId,
        p_fiscal_enabled: fiscalEnabled,
        p_fiscal_payload: fiscalPayload,
        p_fiscal_bridge_reachable: printBridgeReachable,
      }
    );

    if (rpcErr) {
      console.error("[CASSA_CLOSE_PRODUCT_ERROR]", rpcErr);
      const stockErr = mapCassaStockRpcError(rpcErr.message);
      if (stockErr) {
        return NextResponse.json(
          {
            error: stockErr.message,
            code: stockErr.code,
            product_id: stockErr.productId,
          },
          { status: stockErr.status }
        );
      }
      return NextResponse.json(
        { error: rpcErr.message ?? "Errore chiusura cassa" },
        { status: 500 }
      );
    }

    const rpcRow =
      Array.isArray(rpcData) && rpcData.length > 0 ? rpcData[0] : null;
    const { saleId, fiscalPrintJobId, reusedSale } = coerceRpcCloseSale(rpcRow);

    if (saleId == null || !Number.isFinite(saleId)) {
      return NextResponse.json(
        { error: "RPC non ha restituito sale_id" },
        { status: 500 }
      );
    }

    if (appointmentId != null && appointmentId > 0) {
      await supabaseAdmin
        .from("cassa_checkout_drafts")
        .delete()
        .eq("salon_id", salonId)
        .eq("appointment_id", appointmentId);
    }

    return NextResponse.json({
      success: true,
      ok: true,
      sale_id: saleId,
      fiscal_print_job_id: fiscalPrintJobId ?? undefined,
      printer_enabled: printerEnabled,
      ...(printerEnabled && epsonFiscalPeriod !== "skipped"
        ? { epson_fiscal_period: epsonFiscalPeriod }
        : {}),
      ...(fiscalEnabled
        ? {
            print_bridge_reachable: printBridgeReachable,
            ...(printBridgeWarning
              ? {
                  print_bridge_warning: printBridgeWarning,
                  warning: printBridgeWarning,
                }
              : {}),
          }
        : {}),
      totals: { subtotal, total: finalTotal, discount: totalDiscount },
      ...(reusedSale ? { idempotent_replay: true as const } : {}),
    });
  } catch (e) {
    console.error("[CASSA_CLOSE_PRODUCT_ERROR]", e);
    return NextResponse.json({ error: errMsg(e) }, { status: 500 });
  }
}