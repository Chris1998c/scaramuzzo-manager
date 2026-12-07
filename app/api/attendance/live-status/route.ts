// GET /api/attendance/live-status?salon_id= — stato in/out per collaboratori del salone.
import { NextResponse } from "next/server";

import { loadLatestAttendanceTypeByStaffIds } from "@/lib/attendance/receptionAttendanceClock";
import {
  requireAttendanceWebAccess,
  salonIdsForAttendanceFilter,
} from "@/lib/attendanceWebAccess";
import { nextAttendancePunchType } from "@/lib/mobile/mobileAttendanceClockInsert";
import { fetchActiveStaffForSalon } from "@/lib/staffForSalon";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const gate = await requireAttendanceWebAccess();
    if (!gate.ok) return gate.response;

    const salonId = Number(new URL(req.url).searchParams.get("salon_id"));
    if (!Number.isInteger(salonId) || salonId <= 0) {
      return NextResponse.json({ error: "salon_id non valido" }, { status: 400 });
    }

    const allowedSalons = salonIdsForAttendanceFilter(gate.access);
    if (allowedSalons !== null && !allowedSalons.includes(salonId)) {
      return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
    }
    if (gate.access.role === "coordinator" && !gate.access.allowedSalonIds.includes(salonId)) {
      return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
    }

    const staffRows = await fetchActiveStaffForSalon(supabaseAdmin, salonId, "id,name");
    const staff = staffRows
      .map((r) => ({
        id: Number((r as { id: unknown }).id),
        name: String((r as { name?: unknown }).name ?? "").trim() || `Staff`,
      }))
      .filter((s) => Number.isInteger(s.id) && s.id > 0);

    const latest = await loadLatestAttendanceTypeByStaffIds(
      supabaseAdmin,
      staff.map((s) => s.id),
    );

    const items = staff.map((s) => {
      const status = latest.get(s.id) ?? "out";
      return {
        staff_id: s.id,
        staff_name: s.name,
        status,
        next_action: nextAttendancePunchType(status),
        is_self: gate.access.staffId != null && gate.access.staffId === s.id,
      };
    });

    return NextResponse.json({ ok: true, salon_id: salonId, items });
  } catch (e) {
    console.error("attendance live-status route:", e);
    return NextResponse.json({ error: "Errore interno" }, { status: 500 });
  }
}
