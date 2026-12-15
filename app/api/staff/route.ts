import { NextResponse } from "next/server";
import { createServerSupabase } from "@/lib/supabaseServer";
import { getUserAccess } from "@/lib/getUserAccess";
import { fetchActiveStaffForSalon } from "@/lib/staffForSalon";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/staff?salonId=
 * Lista collaboratori attivi per la sede (Agenda / Cassa).
 * Authz: sede in allowedSalonIds. Dati via service role (bypass RLS
 * staff.salon_id primario); risposta solo id + name.
 */
export async function GET(req: Request) {
  const supabase = await createServerSupabase();
  const { data: authData } = await supabase.auth.getUser();
  if (!authData?.user) {
    return NextResponse.json({ error: "Non autenticato" }, { status: 401 });
  }

  const access = await getUserAccess();
  if (!["coordinator", "reception", "magazzino"].includes(access.role)) {
    return NextResponse.json({ error: "Non autorizzato" }, { status: 403 });
  }

  const url = new URL(req.url);
  const salonId = Number(url.searchParams.get("salonId") ?? url.searchParams.get("salon_id"));
  if (!Number.isFinite(salonId) || salonId <= 0) {
    return NextResponse.json({ error: "Parametri mancanti" }, { status: 400 });
  }

  if (!access.allowedSalonIds.includes(salonId)) {
    return NextResponse.json({ error: "Salone non consentito" }, { status: 403 });
  }

  try {
    const rows = await fetchActiveStaffForSalon(supabaseAdmin, salonId, "id, name");
    const staff = rows
      .map((r) => ({
        id: Number((r as { id: unknown }).id),
        name: String((r as { name?: unknown }).name ?? "").trim(),
      }))
      .filter((s) => Number.isInteger(s.id) && s.id > 0)
      .map((s) => ({ id: s.id, name: s.name || `Staff #${s.id}` }));

    return NextResponse.json({ staff });
  } catch (e) {
    console.error("api/staff", e);
    return NextResponse.json({ error: "Errore interno" }, { status: 500 });
  }
}
