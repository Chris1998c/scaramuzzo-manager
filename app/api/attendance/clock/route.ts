// POST /api/attendance/clock — timbratura manuale Reception (stesso registro Team App).
import { NextResponse } from "next/server";

import { assertStaffBelongsToSalon } from "@/lib/agenda/appointmentServerValidation";
import { insertReceptionAttendanceClock } from "@/lib/attendance/receptionAttendanceClock";
import {
  requireAttendanceWebAccess,
  salonIdsForAttendanceFilter,
} from "@/lib/attendanceWebAccess";
import { createServerSupabase } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  staff_id?: unknown;
  salon_id?: unknown;
  expected_type?: unknown;
};

export async function POST(req: Request) {
  try {
    const gate = await requireAttendanceWebAccess();
    if (!gate.ok) return gate.response;

    const supabase = await createServerSupabase();
    const { data: auth } = await supabase.auth.getUser();
    const userId = auth?.user?.id;
    if (!userId) {
      return NextResponse.json({ error: "Non autenticato" }, { status: 401 });
    }

    const body = (await req.json().catch(() => ({}))) as Body;
    const staffId = Number(body.staff_id);
    const salonId = Number(body.salon_id);
    const expectedRaw = String(body.expected_type ?? "")
      .trim()
      .toLowerCase();
    const expectedType =
      expectedRaw === "in" || expectedRaw === "out" ? expectedRaw : null;

    if (!Number.isInteger(staffId) || staffId <= 0) {
      return NextResponse.json({ error: "staff_id non valido" }, { status: 400 });
    }
    if (!Number.isInteger(salonId) || salonId <= 0) {
      return NextResponse.json({ error: "salon_id non valido" }, { status: 400 });
    }
    if (!expectedType) {
      return NextResponse.json({ error: "expected_type non valido" }, { status: 400 });
    }

    const allowedSalons = salonIdsForAttendanceFilter(gate.access);
    if (allowedSalons !== null && !allowedSalons.includes(salonId)) {
      return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
    }
    if (gate.access.role === "coordinator" && !gate.access.allowedSalonIds.includes(salonId)) {
      return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
    }

    const belongs = await assertStaffBelongsToSalon(supabaseAdmin, staffId, salonId);
    if (!belongs.ok) {
      return NextResponse.json({ error: belongs.error }, { status: belongs.status });
    }

    const written = await insertReceptionAttendanceClock(supabaseAdmin, {
      staffId,
      salonId,
      expectedType,
      recordedByUserId: userId,
    });

    if (!written.ok) {
      if (written.code === "too_soon") {
        return NextResponse.json(
          {
            error: "Timbratura troppo ravvicinata. Riprova tra pochi secondi.",
            code: "too_soon",
            retry_after_sec: written.retryAfterSec ?? 15,
          },
          { status: 409 },
        );
      }
      if (written.code === "wrong_state") {
        return NextResponse.json(
          {
            error: "Stato presenza già aggiornato. Ricarica e riprova.",
            code: "wrong_state",
          },
          { status: 409 },
        );
      }
      console.error("reception attendance clock rpc:", written.message);
      return NextResponse.json({ error: "Errore timbratura" }, { status: 500 });
    }

    return NextResponse.json({
      ok: true,
      staff_id: staffId,
      salon_id: salonId,
      status: written.newStatus,
      log_id: written.logId,
      source: written.source,
    });
  } catch (e) {
    console.error("attendance clock route:", e);
    return NextResponse.json({ error: "Errore interno" }, { status: 500 });
  }
}
