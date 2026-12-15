import { NextResponse } from "next/server";

import { createServerSupabase } from "@/lib/supabaseServer";
import { getUserAccess } from "@/lib/getUserAccess";
import { probeEpsonFiscalPeriodViaBridge } from "@/lib/fiscal/probeEpsonFiscalPeriod";
import {
  EPSON_FISCAL_PERIOD_GATE_SALON_ID,
  EPSON_FISCAL_PERIOD_INACTIVE_CODE,
  EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
  EPSON_STATUS_UNVERIFIABLE_MESSAGE,
  epsonFiscalPeriodGateAppliesToSalon,
} from "@/lib/fiscal/epsonFiscalPeriod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/print-bridge/epson-status?salon_id=
 * Stato periodo fiscale Epson per UI Cassa / Ricontrolla.
 * Gate attivo solo Roma (salon_id=1).
 */
export async function GET(req: Request) {
  const supabase = await createServerSupabase();
  const { data: authData, error: authErr } = await supabase.auth.getUser();
  if (authErr || !authData?.user) {
    return NextResponse.json({ error: "Non autenticato" }, { status: 401 });
  }

  const access = await getUserAccess();
  if (!["reception", "coordinator", "magazzino"].includes(access.role)) {
    return NextResponse.json({ error: "Non autorizzato" }, { status: 403 });
  }

  const url = new URL(req.url);
  const rawSalon = url.searchParams.get("salon_id");
  const salonId = rawSalon ? Number(rawSalon) : NaN;
  const resolvedSalonId =
    Number.isFinite(salonId) && salonId > 0
      ? Math.trunc(salonId)
      : access.staffSalonId ?? access.defaultSalonId ?? EPSON_FISCAL_PERIOD_GATE_SALON_ID;

  if (
    access.role !== "coordinator" &&
    !access.allowedSalonIds.includes(resolvedSalonId) &&
    access.staffSalonId !== resolvedSalonId
  ) {
    return NextResponse.json({ error: "Sede non consentita" }, { status: 403 });
  }

  if (!epsonFiscalPeriodGateAppliesToSalon(resolvedSalonId)) {
    return NextResponse.json({
      ok: true as const,
      kind: "active" as const,
      message: null,
      fiscal_period: null,
      rt_no_working_period: null,
      blocks_print: false,
      gate_salon: false,
      salon_id: resolvedSalonId,
    });
  }

  const probe = await probeEpsonFiscalPeriodViaBridge(resolvedSalonId);

  if (probe.kind === "inactive") {
    return NextResponse.json({
      ok: false as const,
      kind: "inactive" as const,
      code: EPSON_FISCAL_PERIOD_INACTIVE_CODE,
      message: EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
      fiscal_period: "inactive" as const,
      rt_no_working_period: probe.rt_no_working_period,
      blocks_print: true,
      gate_salon: true,
      salon_id: resolvedSalonId,
      source: probe.source,
      hint: "Esegui la chiusura fiscale sull’Epson (anche da Boss), poi Ricontrolla stampante.",
    });
  }

  if (probe.kind === "unverifiable") {
    return NextResponse.json({
      ok: false as const,
      kind: "unverifiable" as const,
      message: EPSON_STATUS_UNVERIFIABLE_MESSAGE,
      fiscal_period: "unknown" as const,
      rt_no_working_period: null,
      blocks_print: false,
      gate_salon: true,
      salon_id: resolvedSalonId,
      source: probe.source,
    });
  }

  return NextResponse.json({
    ok: true as const,
    kind: "active" as const,
    message: null,
    fiscal_period: probe.fiscal_period ?? "active",
    rt_no_working_period: probe.rt_no_working_period,
    blocks_print: false,
    gate_salon: true,
    salon_id: resolvedSalonId,
    source: probe.source,
  });
}
