import { NextResponse } from "next/server";
import { createServerSupabase } from "@/lib/supabaseServer";
import { getFiscalDocumentBySaleId } from "@/lib/fiscal/getFiscalDocumentBySaleId";
import { computeVoidFiscalEligibility } from "@/lib/fiscal/voidFiscalEligibility";
import { isUncertainFiscalVoid } from "@/lib/fiscal/uncertainFiscalVoid";
import { getEmitSaleReceiptView } from "@/lib/fiscal/enqueueDeferredSaleReceipt";
import { getUserAccess } from "@/lib/getUserAccess";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function toInt(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function errMsg(e: unknown) {
  if (!e) return "unknown";
  if (typeof e === "string") return e;
  if (typeof e === "object" && e && "message" in e) {
    return String((e as { message: unknown }).message);
  }
  return "Errore server";
}

export async function GET(req: Request) {
  try {
    const supabase = await createServerSupabase();
    const { data: authData, error: authErr } = await supabase.auth.getUser();
    if (authErr || !authData?.user) {
      return NextResponse.json({ error: "Non autenticato" }, { status: 401 });
    }

    const access = await getUserAccess();
    if (access.role === "cliente" || access.role === "magazzino") {
      return NextResponse.json({ error: "Non autorizzato" }, { status: 403 });
    }

    const url = new URL(req.url);
    const saleId = toInt(url.searchParams.get("sale_id"));
    if (saleId == null) {
      return NextResponse.json(
        { error: "sale_id obbligatorio e valido" },
        { status: 400 },
      );
    }

    const { data: sale, error: saleErr } = await supabase
      .from("sales")
      .select("id, salon_id")
      .eq("id", saleId)
      .maybeSingle();

    if (saleErr) {
      return NextResponse.json({ error: saleErr.message }, { status: 500 });
    }
    if (!sale) {
      return NextResponse.json({ error: "Vendita non trovata" }, { status: 404 });
    }

    const salonId = Number((sale as { salon_id?: unknown }).salon_id);
    if (
      access.role !== "coordinator" &&
      !access.allowedSalonIds.includes(salonId)
    ) {
      return NextResponse.json({ error: "Non autorizzato" }, { status: 403 });
    }

    const {
      fiscal_status,
      sale_status,
      document,
      void_void_job,
      cancelled_void_job,
    } = await getFiscalDocumentBySaleId(saleId);

    const isCoordinator = access.role === "coordinator";
    const voidEligibility = computeVoidFiscalEligibility({
      isCoordinator,
      fiscalStatus: fiscal_status,
      saleStatus: sale_status,
      document,
      voidVoidJob: void_void_job,
    });

    const uncertain = isUncertainFiscalVoid({
      saleStatus: sale_status,
      voidVoidJob: void_void_job,
      latestCancelledVoidJobId: cancelled_void_job?.job_id ?? null,
    });

    const emitView = await getEmitSaleReceiptView(saleId);
    const emit_receipt = emitView
      ? {
          action: emitView.eligibility.action,
          can_emit: emitView.eligibility.can_emit,
          can_retry: emitView.eligibility.can_retry,
          block_reason: emitView.eligibility.block_reason,
          retry_job_id: emitView.eligibility.retry_job_id,
          payment: emitView.payment,
          payment_error: emitView.payment_error,
          active_job: emitView.active_job,
        }
      : null;

    return NextResponse.json({
      ok: true,
      sale_id: saleId,
      fiscal_status,
      sale_status,
      document,
      void_void_job,
      cancelled_void_job,
      uncertain_fiscal_void: uncertain,
      can_resolve_uncertain_void: uncertain && isCoordinator,
      can_void_fiscal: voidEligibility.canVoid,
      void_blocked_reason: uncertain
        ? "Esito fiscale da verificare sulla stampante Epson (void processing cancellato)."
        : voidEligibility.reason,
      emit_receipt,
    });
  } catch (e) {
    console.error("GET /api/cassa/fiscal-document", e);
    return NextResponse.json({ error: errMsg(e) }, { status: 500 });
  }
}
