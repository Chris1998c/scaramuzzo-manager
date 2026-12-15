import "server-only";

import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { checkPrintBridgeReachable } from "@/lib/printBridgeHealth";
import { resolveSaleReceiptPayment } from "@/lib/fiscal/resolveSaleReceiptPayment";
import { computeEmitSaleReceiptEligibility } from "@/lib/fiscal/emitSaleReceiptEligibility";
import { buildDeferredSaleReceiptPayload } from "@/lib/fiscal/buildDeferredSaleReceiptPayload";
import { validateRequeueFiscalJob } from "@/lib/fiscal/validateFiscalJobRequeue";
import { fetchFiscalPrintJobById } from "@/lib/fiscal/fetchFiscalPrintJobById";
import { getFiscalDocumentBySaleId } from "@/lib/fiscal/getFiscalDocumentBySaleId";
import {
  EPSON_FISCAL_PERIOD_INACTIVE_CODE,
  EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
} from "@/lib/fiscal/epsonFiscalPeriod";
import {
  epsonPeriodBlocksFiscalPrint,
  probeEpsonFiscalPeriodViaBridge,
} from "@/lib/fiscal/probeEpsonFiscalPeriod";

export type EnqueueDeferredSaleReceiptResult =
  | {
      ok: true;
      action: "emit" | "retry";
      job_id: number;
      payment_label: string;
    }
  | {
      ok: false;
      status: number;
      error: string;
      code?: typeof EPSON_FISCAL_PERIOD_INACTIVE_CODE;
    };

async function assertEpsonPeriodAllowsEmit(
  salonId: number,
): Promise<
  | { ok: true }
  | { ok: false; status: number; error: string; code: typeof EPSON_FISCAL_PERIOD_INACTIVE_CODE }
> {
  const probe = await probeEpsonFiscalPeriodViaBridge(salonId);
  if (epsonPeriodBlocksFiscalPrint(probe)) {
    return {
      ok: false,
      status: 409,
      error: EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
      code: EPSON_FISCAL_PERIOD_INACTIVE_CODE,
    };
  }
  return { ok: true };
}

type SaleRow = {
  id: number;
  salon_id: number;
  total_amount: number;
  payment_method: string | null;
  discount: number | null;
  status: string | null;
  fiscal_status: string | null;
  cash_session_id: number | null;
  cash_amount?: number | null;
  card_amount?: number | null;
};

async function loadLatestSaleReceiptJob(saleId: number) {
  const { data, error } = await supabaseAdmin
    .from("fiscal_print_jobs")
    .select("id, status, error_message")
    .eq("sale_id", saleId)
    .eq("kind", "sale_receipt")
    .order("id", { ascending: false })
    .limit(1);
  if (error) throw error;
  const row = (data ?? [])[0] as
    | { id?: unknown; status?: unknown; error_message?: unknown }
    | undefined;
  if (!row?.id) return null;
  return {
    id: Number(row.id),
    status: String(row.status ?? ""),
    error_message:
      row.error_message != null ? String(row.error_message) : null,
  };
}

/**
 * Accoda (o ritenta) sale_receipt sulla stessa vendita.
 * Protezione race: claim ottimistico su fiscal_status + ricontrollo job/documento.
 */
export async function enqueueDeferredSaleReceipt(args: {
  saleId: number;
  userId: string;
  allowedSalonIds: number[];
  isCoordinator: boolean;
}): Promise<EnqueueDeferredSaleReceiptResult> {
  const { saleId, userId } = args;

  const { data: saleRaw, error: saleErr } = await supabaseAdmin
    .from("sales")
    .select(
      "id, salon_id, total_amount, payment_method, discount, status, fiscal_status, cash_session_id",
    )
    .eq("id", saleId)
    .maybeSingle();

  if (saleErr) {
    return { ok: false, status: 500, error: saleErr.message };
  }
  if (!saleRaw) {
    return { ok: false, status: 404, error: "Vendita non trovata" };
  }

  const sale = saleRaw as unknown as SaleRow;
  const salonId = Number(sale.salon_id);
  if (
    !args.isCoordinator &&
    !args.allowedSalonIds.includes(salonId)
  ) {
    return { ok: false, status: 403, error: "Non autorizzato" };
  }

  const payment = resolveSaleReceiptPayment({
    payment_method: sale.payment_method,
    total_amount: Number(sale.total_amount),
    cash_amount: sale.cash_amount ?? null,
    card_amount: sale.card_amount ?? null,
  });

  const docSnap = await getFiscalDocumentBySaleId(saleId);
  const latestJob = await loadLatestSaleReceiptJob(saleId);

  const eligibility = computeEmitSaleReceiptEligibility({
    saleStatus: sale.status,
    fiscalStatus: sale.fiscal_status ?? docSnap.fiscal_status,
    hasSaleReceiptDocument: docSnap.document != null,
    latestSaleReceiptJob: latestJob,
    payment,
  });

  if (eligibility.action === "retry" && eligibility.can_retry) {
    const epsonGate = await assertEpsonPeriodAllowsEmit(salonId);
    if (!epsonGate.ok) return epsonGate;

    const job = await fetchFiscalPrintJobById(eligibility.retry_job_id);
    if (!job) {
      return { ok: false, status: 404, error: "Job fiscale non trovato" };
    }
    const gate = validateRequeueFiscalJob(job, { confirmZReport: false });
    if (!gate.ok) {
      return { ok: false, status: gate.status, error: gate.message };
    }
    const { data, error } = await supabaseAdmin.rpc("requeue_fiscal_print_job", {
      p_job_id: eligibility.retry_job_id,
      p_force: gate.force,
    });
    if (error) {
      return { ok: false, status: 500, error: error.message };
    }
    const newId = Number(data);
    return {
      ok: true,
      action: "retry",
      job_id: Number.isFinite(newId) && newId > 0 ? newId : eligibility.retry_job_id,
      payment_label: eligibility.payment.label,
    };
  }

  if (!eligibility.can_emit) {
    return {
      ok: false,
      status: 409,
      error: eligibility.block_reason ?? "Emissione non consentita",
    };
  }

  const { data: profile, error: profErr } = await supabaseAdmin.rpc(
    "get_fiscal_profile",
    {
      p_salon_id: salonId,
      p_on_date: new Date().toISOString().slice(0, 10),
    },
  );
  if (profErr || !profile?.length) {
    return {
      ok: false,
      status: 400,
      error:
        "Profilo fiscale non trovato per questo salone. Impossibile stampare.",
    };
  }
  const fiscalProfile = profile[0] as {
    legal_name?: string;
    vat_number?: string;
    printer_model?: string;
    printer_serial?: string;
  };

  const { data: itemRows, error: itemsErr } = await supabaseAdmin
    .from("sale_items")
    .select(
      "quantity, price, discount, service_id, product_id, services(name, vat_rate), products(name, vat_rate)",
    )
    .eq("sale_id", saleId);

  if (itemsErr) {
    return { ok: false, status: 500, error: itemsErr.message };
  }
  if (!itemRows?.length) {
    return {
      ok: false,
      status: 400,
      error: "Vendita senza righe: impossibile costruire lo scontrino.",
    };
  }

  const deferredItems = (itemRows as Record<string, unknown>[]).map((r) => {
    const svc = r.services as { name?: unknown; vat_rate?: unknown } | null;
    const prod = r.products as { name?: unknown; vat_rate?: unknown } | null;
    const isService = r.service_id != null;
    const name = isService
      ? String(svc?.name ?? "SERVIZIO")
      : String(prod?.name ?? "PRODOTTO");
    const vat = Number(isService ? svc?.vat_rate : prod?.vat_rate);
    return {
      kind: (isService ? "service" : "product") as "service" | "product",
      name,
      quantity: Math.max(1, Math.trunc(Number(r.quantity) || 1)),
      unit_price: Number(r.price) || 0,
      line_discount: Number(r.discount) || 0,
      vat_rate: Number.isFinite(vat) && vat >= 0 ? vat : 22,
    };
  });

  const payload = buildDeferredSaleReceiptPayload({
    saleId,
    totalAmount: Number(sale.total_amount),
    globalDiscount: Number(sale.discount) || 0,
    items: deferredItems,
    payment: eligibility.payment,
    profile: {
      legal_name: String(fiscalProfile.legal_name ?? ""),
      vat_number: String(fiscalProfile.vat_number ?? ""),
      printer_model: String(fiscalProfile.printer_model ?? ""),
      printer_serial: String(fiscalProfile.printer_serial ?? ""),
    },
  });

  const epsonGate = await assertEpsonPeriodAllowsEmit(salonId);
  if (!epsonGate.ok) return epsonGate;

  const bridge = await checkPrintBridgeReachable();
  const nextFiscalStatus = bridge.ok ? "queued" : "pending";

  const cashSessionId =
    sale.cash_session_id != null && Number(sale.cash_session_id) > 0
      ? Number(sale.cash_session_id)
      : null;

  const { data: inserted, error: insErr } = await supabaseAdmin
    .from("fiscal_print_jobs")
    .insert({
      salon_id: salonId,
      created_by: userId,
      kind: "sale_receipt",
      sale_id: saleId,
      cash_session_id: cashSessionId,
      printer_model: fiscalProfile.printer_model ?? null,
      printer_serial: fiscalProfile.printer_serial ?? null,
      payload,
      status: "pending",
    })
    .select("id")
    .single();

  if (insErr || !inserted?.id) {
    return {
      ok: false,
      status: 500,
      error: insErr?.message ?? "Errore creazione job fiscale",
    };
  }

  const jobId = Number(inserted.id);

  // Anti doppio-clic / due postazioni: se risulta più di un job attivo, annulla il nostro.
  const { data: activeJobs, error: activeErr } = await supabaseAdmin
    .from("fiscal_print_jobs")
    .select("id")
    .eq("sale_id", saleId)
    .eq("kind", "sale_receipt")
    .in("status", ["pending", "processing"])
    .order("id", { ascending: true });

  if (activeErr) {
    return { ok: false, status: 500, error: activeErr.message };
  }

  const activeIds = (activeJobs ?? []).map((j) => Number((j as { id: unknown }).id));
  if (activeIds.length > 1 && activeIds[0] !== jobId) {
    await supabaseAdmin
      .from("fiscal_print_jobs")
      .update({
        status: "cancelled",
        error_message: "duplicate_deferred_emit: altro job già attivo sulla vendita",
        completed_at: new Date().toISOString(),
      })
      .eq("id", jobId)
      .eq("status", "pending");
    return {
      ok: false,
      status: 409,
      error:
        "Vendita già in elaborazione da un’altra postazione: aggiorna e riprova.",
    };
  }

  const againDoc = await getFiscalDocumentBySaleId(saleId);
  if (againDoc.document) {
    await supabaseAdmin
      .from("fiscal_print_jobs")
      .update({
        status: "cancelled",
        error_message: "duplicate_deferred_emit: documento già presente",
        completed_at: new Date().toISOString(),
      })
      .eq("id", jobId)
      .eq("status", "pending");
    return {
      ok: false,
      status: 409,
      error: "Scontrino già emesso: non è consentito emetterne un altro.",
    };
  }

  await supabaseAdmin
    .from("sales")
    .update({ fiscal_status: nextFiscalStatus })
    .eq("id", saleId)
    .eq("status", "posted")
    .neq("fiscal_status", "printed");

  return {
    ok: true,
    action: "emit",
    job_id: jobId,
    payment_label: eligibility.payment.label,
  };
}

/** Snapshot eligibilità + pagamento per UI (sola lettura). */
export async function getEmitSaleReceiptView(saleId: number) {
  const { data: saleRaw, error } = await supabaseAdmin
    .from("sales")
    .select(
      "id, total_amount, payment_method, status, fiscal_status",
    )
    .eq("id", saleId)
    .maybeSingle();
  if (error) throw error;
  if (!saleRaw) return null;

  const sale = saleRaw as {
    total_amount: number;
    payment_method: string | null;
    status: string | null;
    fiscal_status: string | null;
    cash_amount?: number | null;
    card_amount?: number | null;
  };

  const payment = resolveSaleReceiptPayment({
    payment_method: sale.payment_method,
    total_amount: Number(sale.total_amount),
    cash_amount: sale.cash_amount ?? null,
    card_amount: sale.card_amount ?? null,
  });
  const docSnap = await getFiscalDocumentBySaleId(saleId);
  const latestJob = await loadLatestSaleReceiptJob(saleId);
  const eligibility = computeEmitSaleReceiptEligibility({
    saleStatus: sale.status ?? docSnap.sale_status,
    fiscalStatus: sale.fiscal_status ?? docSnap.fiscal_status,
    hasSaleReceiptDocument: docSnap.document != null,
    latestSaleReceiptJob: latestJob,
    payment,
  });

  return {
    eligibility,
    payment: payment.ok
      ? {
          label: payment.label,
          method: payment.payment_method,
          total_amount: payment.total_amount,
          cash_amount: payment.cash_amount,
          card_amount: payment.card_amount,
        }
      : null,
    payment_error: payment.ok ? null : payment.error,
    active_job: latestJob,
  };
}
