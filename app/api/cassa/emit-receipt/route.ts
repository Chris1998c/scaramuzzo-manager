import { NextResponse } from "next/server";
import { createServerSupabase } from "@/lib/supabaseServer";
import { getUserAccess } from "@/lib/getUserAccess";
import { enqueueDeferredSaleReceipt } from "@/lib/fiscal/enqueueDeferredSaleReceipt";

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

/**
 * Emette (o ritenta) lo scontrino sulla stessa vendita già incassata.
 * Non crea una seconda vendita; pagamento solo da dati vendita.
 */
export async function POST(req: Request) {
  try {
    const supabase = await createServerSupabase();
    const { data: authData, error: authErr } = await supabase.auth.getUser();
    if (authErr || !authData?.user) {
      return NextResponse.json({ error: "Non autenticato" }, { status: 401 });
    }

    const access = await getUserAccess();
    if (!["reception", "coordinator"].includes(access.role)) {
      return NextResponse.json({ error: "Non autorizzato" }, { status: 403 });
    }

    let body: { sale_id?: unknown };
    try {
      body = (await req.json()) as { sale_id?: unknown };
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const saleId = toInt(body.sale_id);
    if (saleId == null) {
      return NextResponse.json(
        { error: "sale_id obbligatorio e valido" },
        { status: 400 },
      );
    }

    const result = await enqueueDeferredSaleReceipt({
      saleId,
      userId: authData.user.id,
      allowedSalonIds: access.allowedSalonIds,
      isCoordinator: access.role === "coordinator",
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          ...(result.code ? { code: result.code } : {}),
        },
        { status: result.status },
      );
    }

    return NextResponse.json({
      ok: true,
      action: result.action,
      job_id: result.job_id,
      payment_label: result.payment_label,
      sale_id: saleId,
    });
  } catch (e) {
    console.error("POST /api/cassa/emit-receipt", e);
    return NextResponse.json({ error: errMsg(e) }, { status: 500 });
  }
}
