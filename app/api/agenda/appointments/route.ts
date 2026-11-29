import { NextResponse } from "next/server";
import { createServerSupabase } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getUserAccess } from "@/lib/getUserAccess";
import {
  normalizeStaffId,
  parseLocal,
  snapToAgendaSlot,
  toNoZ,
} from "@/lib/agenda/agendaContract";
import {
  assertStaffBelongsToSalon,
  resolveAgendaServiceLines,
} from "@/lib/agenda/appointmentServerValidation";
import {
  assertStaffScheduledForStartTime,
  isoDateFromAgendaStartTime,
  isStaffScheduleConflictError,
} from "@/lib/agenda/assertStaffSchedule";
import { fetchOperationalCalendarSnapshot } from "@/lib/salonOperationalCalendar";
import {
  assertBatchInternalStaffSlotsFree,
  assertStaffSlotFree,
  isStaffSlotConflictOrDbError,
  STAFF_SLOT_CONFLICT_MESSAGE,
} from "@/lib/agenda/assertStaffSlotFree";
import { buildContiguousAgendaLines } from "@/lib/agenda/buildContiguousAgendaLines";
import { createAppointmentWithServicesAtomic } from "@/lib/agenda/createAppointmentWithServicesAtomic";
import { fetchStaffScheduleForSalon } from "@/lib/staffSchedule";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ServiceInput = {
  service_id: number;
  staff_id?: number | null;
  duration_minutes: number;
  price: number;
  vat_rate: number;
};

type CreateAppointmentBody = {
  salon_id: number;
  customer_id: string | number;
  start_time: string;
  notes?: string | null;
  services: ServiceInput[];
};

function toInt(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function errMsg(e: unknown): string {
  if (!e) return "unknown";
  if (typeof e === "string") return e;
  if (typeof e === "object" && "message" in e) return String((e as { message?: unknown }).message);
  try {
    return JSON.stringify(e);
  } catch {
    return "unknown";
  }
}

export async function POST(req: Request) {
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

    const body = (await req.json().catch(() => null)) as CreateAppointmentBody | null;
    if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });

    const salonId = toInt(body.salon_id);
    const customerIdRaw = body.customer_id;
    const customerId = String(customerIdRaw ?? "").trim();
    const services = Array.isArray(body.services) ? body.services : [];
    const notes = body.notes == null || String(body.notes).trim() === "" ? null : String(body.notes).trim();

    if (!salonId || salonId <= 0) {
      return NextResponse.json({ error: "salon_id non valido" }, { status: 400 });
    }
    if (!customerId) {
      return NextResponse.json({ error: "customer_id non valido" }, { status: 400 });
    }
    if (!services.length) {
      return NextResponse.json({ error: "Almeno un servizio è obbligatorio" }, { status: 400 });
    }

    if (role === "reception") {
      const mySalonId = access.staffSalonId;
      if (!mySalonId || salonId !== mySalonId) {
        return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
      }
    } else if (!access.allowedSalonIds.includes(salonId)) {
      return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
    }

    const { data: customerRow, error: customerErr } = await supabaseAdmin
      .from("customers")
      .select("id")
      .eq("id", customerId)
      .maybeSingle();
    if (customerErr) return NextResponse.json({ error: customerErr.message }, { status: 500 });
    if (!customerRow) return NextResponse.json({ error: "Cliente non trovato" }, { status: 404 });

    const serviceIds = services.map((s) => toInt(s.service_id)).filter((id): id is number => !!id && id > 0);
    if (serviceIds.length !== services.length) {
      return NextResponse.json({ error: "service_id non valido" }, { status: 400 });
    }

    const resolvedServices = await resolveAgendaServiceLines(supabaseAdmin, salonId, serviceIds);
    if (!resolvedServices.ok) {
      return NextResponse.json({ error: resolvedServices.error }, { status: resolvedServices.status });
    }

    const normalizedLines: Array<{
      service_id: number;
      staff_id: number | null;
      duration_minutes: number;
      duration_active: number;
      duration_processing: number;
      need_processing: boolean;
      price: number;
      vat_rate: number;
    }> = [];

    for (const s of services) {
      const serviceId = toInt(s.service_id)!;
      const resolved = resolvedServices.data.get(serviceId);
      if (!resolved) {
        return NextResponse.json({ error: `Servizio non valido (id ${serviceId}).` }, { status: 400 });
      }

      const staffId = normalizeStaffId(s.staff_id);
      const staffGate = await assertStaffBelongsToSalon(supabaseAdmin, staffId, salonId);
      if (!staffGate.ok) {
        return NextResponse.json({ error: staffGate.error }, { status: staffGate.status });
      }

      normalizedLines.push({
        service_id: serviceId,
        staff_id: staffId,
        duration_minutes: resolved.duration_minutes,
        duration_active: resolved.duration_active,
        duration_processing: resolved.duration_processing,
        need_processing: resolved.need_processing,
        price: resolved.price,
        vat_rate: resolved.vat_rate,
      });
    }

    const snappedStart = toNoZ(snapToAgendaSlot(parseLocal(String(body.start_time))));
    const firstServiceStaff = normalizedLines[0]?.staff_id ?? null;

    const scheduleMap = await fetchStaffScheduleForSalon(supabaseAdmin, salonId);
    const opIsoDate = isoDateFromAgendaStartTime(snappedStart);
    const staffIdsForOp = [
      ...new Set(
        normalizedLines
          .map((l) => l.staff_id)
          .filter((id): id is number => id != null),
      ),
    ];
    const operationalSnapshot =
      opIsoDate != null
        ? await fetchOperationalCalendarSnapshot(
            supabaseAdmin,
            salonId,
            opIsoDate,
            staffIdsForOp,
          )
        : undefined;

    const timedLines = buildContiguousAgendaLines(snappedStart, normalizedLines);
    const batchLines = timedLines.map((line) => ({
      staffId: line.staff_id,
      startTime: line.start_time,
      durationMinutes: line.duration_minutes,
      duration_active: line.duration_active,
      duration_processing: line.duration_processing,
      need_processing: line.need_processing,
    }));

    try {
      assertBatchInternalStaffSlotsFree(batchLines);
    } catch (e) {
      if (isStaffSlotConflictOrDbError(e)) {
        return NextResponse.json({ error: STAFF_SLOT_CONFLICT_MESSAGE }, { status: 409 });
      }
      throw e;
    }

    for (const line of timedLines) {
      if (line.staff_id != null) {
        await assertStaffScheduledForStartTime({
          supabase: supabaseAdmin,
          salonId,
          staffId: line.staff_id,
          startTime: line.start_time,
          durationMinutes: line.duration_minutes,
          scheduleMap,
          operationalSnapshot,
          operationalIsoDate: opIsoDate ?? undefined,
        });
        await assertStaffSlotFree({
          supabase: supabaseAdmin,
          salonId,
          staffId: line.staff_id,
          startTime: line.start_time,
          endTime: line.end_time,
          durationMinutes: line.duration_minutes,
          duration_active: line.duration_active,
          duration_processing: line.duration_processing,
          need_processing: line.need_processing,
        });
      }
    }

    // Persistenza atomica: testata + servizi in una sola transazione Postgres.
    // Evita residui se il trigger overlap/altro errore fallisce dopo l'header
    // (bug b5a4613: early 409 su insert riga lasciava appointments orfani).
    const created = await createAppointmentWithServicesAtomic(supabaseAdmin, {
      header: {
        salon_id: salonId,
        customer_id: customerId,
        staff_id: firstServiceStaff,
        start_time: snappedStart,
        end_time: snappedStart,
        status: "scheduled",
        notes,
      },
      lines: timedLines.map((line) => ({
        service_id: line.service_id,
        staff_id: line.staff_id,
        start_time: line.start_time,
        duration_minutes: line.duration_minutes,
        duration_active: line.duration_active,
        duration_processing: line.duration_processing,
        need_processing: line.need_processing,
        price: line.price,
        vat_rate: line.vat_rate,
      })),
    });
    if (!created.ok) {
      // Throw: catch mappa 409 conflitto / 500 generico. La RPC è transazionale:
      // nessun id esposto e nessun residuo se il fallimento avviene sulle righe.
      throw created.error;
    }
    return NextResponse.json({ ok: true, appointment_id: created.appointmentId });
  } catch (e) {
    if (isStaffScheduleConflictError(e) || isStaffSlotConflictOrDbError(e)) {
      return NextResponse.json(
        {
          error: isStaffSlotConflictOrDbError(e)
            ? STAFF_SLOT_CONFLICT_MESSAGE
            : (e as Error).message,
        },
        { status: 409 },
      );
    }
    console.error("[agenda/appointments] create failed:", errMsg(e));
    return NextResponse.json({ error: "Errore creazione appuntamento" }, { status: 500 });
  }
}
