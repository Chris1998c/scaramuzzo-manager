// GET /api/cassa/today-sales?salon_id=
// Lista vendite di oggi (ledger) per salone — stessi permessi di /api/cassa/report.
import { NextResponse } from "next/server";
import { createServerSupabase } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getUserAccess } from "@/lib/getUserAccess";
import { listTodaySalesForSalon } from "@/lib/cassa/listTodaySales";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function errMsg(e: unknown) {
  if (!e) return "unknown";
  if (typeof e === "string") return e;
  if (typeof e === "object" && e && "message" in e) {
    return String((e as { message: unknown }).message);
  }
  try {
    return JSON.stringify(e);
  } catch {
    return "unknown";
  }
}

function toInt(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

export async function GET(req: Request) {
  try {
    const supabase = await createServerSupabase();
    const { data: authData, error: authErr } = await supabase.auth.getUser();
    if (authErr || !authData?.user) {
      return NextResponse.json({ error: "Non autenticato" }, { status: 401 });
    }

    const access = await getUserAccess();
    const role = access.role;

    if (!["reception", "coordinator", "magazzino"].includes(role)) {
      return NextResponse.json({ error: "Non autorizzato" }, { status: 403 });
    }

    const url = new URL(req.url);
    const qSalon = toInt(url.searchParams.get("salon_id"));
    let salonId: number | null = qSalon;

    if (role === "reception") {
      const sid = access.staffSalonId;
      if (!sid) {
        return NextResponse.json(
          { error: "Reception senza staff.salon_id associato" },
          { status: 403 },
        );
      }
      salonId = sid;
    }

    if (!salonId || salonId <= 0) {
      return NextResponse.json(
        { error: "salon_id missing/invalid" },
        { status: 400 },
      );
    }

    if (role !== "reception" && !access.allowedSalonIds.includes(salonId)) {
      return NextResponse.json(
        { error: "salon_id non consentito per questo utente" },
        { status: 403 },
      );
    }

    const { data: salonRow, error: salonErr } = await supabaseAdmin
      .from("salons")
      .select("id, name")
      .eq("id", salonId)
      .maybeSingle();

    if (salonErr) {
      return NextResponse.json({ error: salonErr.message }, { status: 500 });
    }
    if (!salonRow) {
      return NextResponse.json({ error: "Salone non trovato" }, { status: 404 });
    }

    const { day, sales } = await listTodaySalesForSalon(supabaseAdmin, salonId);

    return NextResponse.json({
      ok: true,
      salon: {
        id: Number((salonRow as { id: number }).id),
        name: (salonRow as { name?: string | null }).name ?? null,
      },
      day,
      sales,
    });
  } catch (e) {
    console.error("GET /api/cassa/today-sales", e);
    return NextResponse.json({ error: errMsg(e) }, { status: 500 });
  }
}
