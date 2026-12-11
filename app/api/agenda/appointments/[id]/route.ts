import { NextResponse } from "next/server";
import { createServerSupabase } from "@/lib/supabaseServer";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getUserAccess } from "@/lib/getUserAccess";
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
  computeLineEndTime,
  findStaffSlotOverlap,
  isStaffSlotConflictOrDbError,
  STAFF_SLOT_CONFLICT_MESSAGE,
} from "@/lib/agenda/assertStaffSlotFree";
import {
  canModifyAppointmentHeader,
  normalizeAgendaStatus,
} from "@/lib/agenda/appointmentLifecycle";
import {
  patchAppointmentServiceLinesAtomic,
  type AppointmentHeaderAtomicPatch,
  type AppointmentServiceLineAtomicPatch,
} from "@/lib/agenda/patchAppointmentServiceLinesAtomic";
import { replaceAppointmentServiceLinesAtomic } from "@/lib/agenda/replaceAppointmentServiceLinesAtomic";
import { buildContiguousAgendaLines } from "@/lib/agenda/buildContiguousAgendaLines";
import { shiftAppointmentLineStart } from "@/lib/agenda/shiftAppointmentLineStarts";
import { fetchStaffScheduleForSalon } from "@/lib/staffSchedule";
import {
  clampDurationMinutes,
  computeHeaderFromLines,
  normalizeStaffId,
  parseLocal,
  snapToAgendaSlot,
  syncAppointmentHeaderFromDb,
  toNoZ,
} from "@/lib/agenda/agendaContract";
import {
  CUSTOMER_APP_NO_HARD_DELETE_MESSAGE,
  isCustomerAppAppointmentSource,
} from "@/lib/agenda/appointmentDeletePolicy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ServiceLineStaffPatch = {
  line_id: number;
  staff_id: number | null;
};

type ServiceReplaceInput = {
  service_id: number;
  staff_id?: number | null;
  duration_minutes?: number;
  price?: number;
  vat_rate?: number;
};

type PatchBody = Partial<{
  customer_id: string | number | null;
  notes: string | null;
  start_time: string;
  end_time: string;
  staff_id: number | null;
  /** Batch per-riga: applicato atomicamente con eventuale shift orario. */
  service_line_staff: ServiceLineStaffPatch[];
  /** Sostituzione completa composizione servizi (stesso appointment_id). */
  services: ServiceReplaceInput[];
}>;

function toInt(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

const DELETE_BLOCKED_MESSAGE =
  "Appuntamento già operativo o collegato a una vendita: non può essere eliminato. Puoi annullarlo o gestirlo dallo storico.";

const NON_DELETABLE_STATUSES = new Set(["done", "in_sala"]);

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

export async function PATCH(
  req: Request,
  ctx: { params: Promise<{ id: string }> }
) {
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

    const { id: idRaw } = await ctx.params;
    const appointmentId = toInt(idRaw);
    if (!appointmentId || appointmentId <= 0) {
      return NextResponse.json({ error: "id appuntamento non valido" }, { status: 400 });
    }

    const { data: appt, error: apptErr } = await supabaseAdmin
      .from("appointments")
      .select("id, salon_id, start_time, end_time, staff_id, status, sale_id")
      .eq("id", appointmentId)
      .maybeSingle();
    if (apptErr) return NextResponse.json({ error: apptErr.message }, { status: 500 });
    if (!appt) return NextResponse.json({ error: "Appuntamento non trovato" }, { status: 404 });

    const salonId = toInt((appt as { salon_id?: unknown }).salon_id);
    if (!salonId || salonId <= 0) {
      return NextResponse.json({ error: "salon_id appuntamento non valido" }, { status: 500 });
    }
    if (role === "reception") {
      const mySalonId = access.staffSalonId;
      if (!mySalonId || salonId !== mySalonId) {
        return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
      }
    } else if (!access.allowedSalonIds.includes(salonId)) {
      return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
    }

    const body = (await req.json().catch(() => ({}))) as PatchBody;
    let staffSlotWarning: string | undefined;
    const metaPatch: Record<string, unknown> = {};
    if (body.customer_id !== undefined) {
      if (body.customer_id === null || String(body.customer_id).trim() === "") {
        return NextResponse.json({ error: "customer_id non valido" }, { status: 400 });
      }
      metaPatch.customer_id = String(body.customer_id).trim();
    }
    if (body.notes !== undefined) {
      metaPatch.notes = body.notes == null || String(body.notes).trim() === "" ? null : String(body.notes).trim();
    }

    const oldStart = parseLocal(String((appt as { start_time?: string }).start_time ?? ""));
    const oldEnd = (appt as { end_time?: string | null }).end_time
      ? parseLocal(String((appt as { end_time?: string | null }).end_time))
      : new Date(oldStart.getTime() + clampDurationMinutes(30) * 60_000);

    const hasStartInput = body.start_time !== undefined;
    const hasEndInput = body.end_time !== undefined;
    const hasStaffInput = body.staff_id !== undefined;
    const newStart = hasStartInput
      ? snapToAgendaSlot(parseLocal(String(body.start_time)))
      : oldStart;
    const newEndInput = hasEndInput
      ? snapToAgendaSlot(parseLocal(String(body.end_time)))
      : null;
    const staffNorm =
      hasStaffInput
        ? normalizeStaffId(body.staff_id)
        : normalizeStaffId((appt as { staff_id?: unknown }).staff_id);

    const deltaMs = newStart.getTime() - oldStart.getTime();
    const timeChanged = hasStartInput && deltaMs !== 0;
    const staffChanged = hasStaffInput && staffNorm !== normalizeStaffId((appt as { staff_id?: unknown }).staff_id);

    const rawLineStaff = Array.isArray(body.service_line_staff) ? body.service_line_staff : [];
    const perLineStaff = new Map<number, number | null>();
    for (const entry of rawLineStaff) {
      const lineId = toInt((entry as ServiceLineStaffPatch)?.line_id);
      if (!lineId || lineId <= 0) {
        return NextResponse.json({ error: "service_line_staff.line_id non valido" }, { status: 400 });
      }
      perLineStaff.set(lineId, normalizeStaffId((entry as ServiceLineStaffPatch).staff_id));
    }
    const hasPerLineStaff = perLineStaff.size > 0;

    const hasServicesReplace = Array.isArray(body.services);
    const hasPatchPayload =
      body.customer_id !== undefined ||
      body.notes !== undefined ||
      hasStartInput ||
      hasEndInput ||
      hasStaffInput ||
      hasPerLineStaff ||
      hasServicesReplace;

    if (hasPatchPayload) {
      const headerGuard = canModifyAppointmentHeader({
        status: (appt as { status?: unknown }).status,
        sale_id: (appt as { sale_id?: unknown }).sale_id,
      });
      if (!headerGuard.allowed) {
        return NextResponse.json({ error: headerGuard.error }, { status: 409 });
      }
    }

    if (timeChanged) {
      const oldDay = isoDateFromAgendaStartTime(toNoZ(oldStart));
      const newDay = isoDateFromAgendaStartTime(toNoZ(newStart));
      if (oldDay && newDay && oldDay !== newDay) {
        const st = normalizeAgendaStatus((appt as { status?: unknown }).status);
        if (st === "in_sala") {
          return NextResponse.json(
            { error: "Appuntamento in sala: spostamento data non consentito" },
            { status: 409 },
          );
        }
      }
    }

    // --- Replace completo servizi (stesso appointment_id, rebuild contiguo) ---
    if (hasServicesReplace) {
      const services = body.services ?? [];
      if (!services.length) {
        return NextResponse.json(
          { error: "Aggiungi almeno un servizio prima di salvare." },
          { status: 400 },
        );
      }

      const serviceIds = services
        .map((s) => toInt(s.service_id))
        .filter((id): id is number => !!id && id > 0);
      if (serviceIds.length !== services.length) {
        return NextResponse.json({ error: "service_id non valido" }, { status: 400 });
      }

      const { data: existingLines } = await supabaseAdmin
        .from("appointment_services")
        .select("id, service_id")
        .eq("appointment_id", appointmentId)
        .order("start_time", { ascending: true });
      const allowExistingVisibility = new Set<number>();
      /** Pool id riusabili per service_id (ordine start_time). */
      const reusableIdsByService = new Map<number, number[]>();
      for (const row of existingLines ?? []) {
        const sid = toInt((row as { service_id?: unknown }).service_id);
        const lid = toInt((row as { id?: unknown }).id);
        if (sid && sid > 0) allowExistingVisibility.add(sid);
        if (sid && sid > 0 && lid && lid > 0) {
          const pool = reusableIdsByService.get(sid) ?? [];
          pool.push(lid);
          reusableIdsByService.set(sid, pool);
        }
      }

      const resolvedServices = await resolveAgendaServiceLines(
        supabaseAdmin,
        salonId,
        serviceIds,
        { allowWithoutAgendaVisibilityIds: allowExistingVisibility },
      );
      if (!resolvedServices.ok) {
        return NextResponse.json(
          { error: resolvedServices.error },
          { status: resolvedServices.status },
        );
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
          return NextResponse.json(
            { error: `Servizio non valido (id ${serviceId}).` },
            { status: 400 },
          );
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

      const snappedStart = toNoZ(newStart);
      const timedLines = buildContiguousAgendaLines(snappedStart, normalizedLines);

      try {
        assertBatchInternalStaffSlotsFree(
          timedLines.map((line) => ({
            staffId: line.staff_id,
            startTime: line.start_time,
            durationMinutes: line.duration_minutes,
            duration_active: line.duration_active,
            duration_processing: line.duration_processing,
            need_processing: line.need_processing,
          })),
        );
      } catch (e) {
        if (isStaffSlotConflictOrDbError(e)) {
          return NextResponse.json({ error: STAFF_SLOT_CONFLICT_MESSAGE }, { status: 409 });
        }
        throw e;
      }

      const scheduleMap = await fetchStaffScheduleForSalon(supabaseAdmin, salonId);
      const opIsoDate = isoDateFromAgendaStartTime(snappedStart);
      const staffIdsForOp = [
        ...new Set(
          timedLines.map((l) => l.staff_id).filter((id): id is number => id != null),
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

      for (const line of timedLines) {
        if (line.staff_id == null) continue;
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
        if (
          !staffSlotWarning &&
          (await findStaffSlotOverlap({
            supabase: supabaseAdmin,
            salonId,
            staffId: line.staff_id,
            startTime: line.start_time,
            endTime: line.end_time,
            durationMinutes: line.duration_minutes,
            duration_active: line.duration_active,
            duration_processing: line.duration_processing,
            need_processing: line.need_processing,
            excludeAppointmentId: appointmentId,
          }))
        ) {
          staffSlotWarning = STAFF_SLOT_CONFLICT_MESSAGE;
        }
      }

      const headerComputed = computeHeaderFromLines(
        timedLines.map((l, i) => ({
          id: i + 1,
          start_time: l.start_time,
          duration_minutes: l.duration_minutes,
          staff_id: l.staff_id,
        })),
      );
      const header: AppointmentHeaderAtomicPatch = {
        start_time: headerComputed.start_time,
        end_time: headerComputed.end_time,
        staff_id: headerComputed.staff_id,
        staff_id_set: true,
      };
      if (metaPatch.customer_id !== undefined) {
        header.customer_id = String(metaPatch.customer_id);
      }
      if (metaPatch.notes !== undefined) {
        header.notes = metaPatch.notes as string | null;
      }

      const replaced = await replaceAppointmentServiceLinesAtomic(supabaseAdmin, {
        appointmentId,
        lines: timedLines.map((l) => {
          const pool = reusableIdsByService.get(l.service_id) ?? [];
          const reusedId = pool.shift() ?? null;
          return {
            id: reusedId,
            service_id: l.service_id,
            staff_id: l.staff_id,
            start_time: l.start_time,
            duration_minutes: l.duration_minutes,
            duration_active: l.duration_active,
            duration_processing: l.duration_processing,
            need_processing: l.need_processing,
            price: l.price,
            vat_rate: l.vat_rate,
          };
        }),
        header,
      });
      if (!replaced.ok) {
        return NextResponse.json({ error: replaced.error.message }, { status: 500 });
      }

      return NextResponse.json({
        ok: true,
        appointment_id: appointmentId,
        ...(staffSlotWarning ? { warning: staffSlotWarning } : {}),
      });
    }

    const { data: lineRows, error: linesErr } = await supabaseAdmin
      .from("appointment_services")
      .select(
        "id, start_time, duration_minutes, duration_active, duration_processing, need_processing, staff_id",
      )
      .eq("appointment_id", appointmentId)
      .order("start_time", { ascending: true })
      .order("id", { ascending: true });
    if (linesErr) return NextResponse.json({ error: linesErr.message }, { status: 500 });

    if (hasPerLineStaff) {
      const knownIds = new Set(
        (lineRows ?? [])
          .map((l) => toInt((l as { id?: unknown }).id))
          .filter((id): id is number => id != null && id > 0),
      );
      for (const lineId of perLineStaff.keys()) {
        if (!knownIds.has(lineId)) {
          return NextResponse.json(
            { error: `Riga servizio ${lineId} non appartiene all'appuntamento` },
            { status: 400 },
          );
        }
      }
    }

    const staffIdsToGate = new Set<number>();
    if (staffChanged && staffNorm != null) staffIdsToGate.add(staffNorm);
    for (const sid of perLineStaff.values()) {
      if (sid != null) staffIdsToGate.add(sid);
    }
    for (const sid of staffIdsToGate) {
      const staffGate = await assertStaffBelongsToSalon(supabaseAdmin, sid, salonId);
      if (!staffGate.ok) {
        return NextResponse.json({ error: staffGate.error }, { status: staffGate.status });
      }
    }

    type ProposedLine = {
      id: number;
      start_time: string;
      duration_minutes: number;
      staff_id: number | null;
      duration_active: number | null | undefined;
      duration_processing: number | null | undefined;
      need_processing: boolean | null | undefined;
      startChanged: boolean;
      staffChanged: boolean;
    };

    const proposedLines: ProposedLine[] = [];
    for (const l of lineRows ?? []) {
      const lineId = toInt((l as { id?: unknown }).id);
      if (!lineId || lineId <= 0) continue;
      const currentStart = String((l as { start_time?: unknown }).start_time ?? "");
      const duration = Number((l as { duration_minutes?: unknown }).duration_minutes);
      if (!currentStart || !Number.isFinite(duration) || duration <= 0) continue;

      const currentStaff = normalizeStaffId((l as { staff_id?: unknown }).staff_id);
      let nextStaff = currentStaff;
      let lineStaffChanged = false;
      if (perLineStaff.has(lineId)) {
        nextStaff = perLineStaff.get(lineId) ?? null;
        lineStaffChanged = nextStaff !== currentStaff;
      } else if (staffChanged) {
        nextStaff = staffNorm;
        lineStaffChanged = nextStaff !== currentStaff;
      }

      const nextStart = timeChanged
        ? shiftAppointmentLineStart(currentStart, deltaMs)
        : currentStart;

      proposedLines.push({
        id: lineId,
        start_time: nextStart,
        duration_minutes: duration,
        staff_id: nextStaff,
        duration_active: (l as { duration_active?: unknown }).duration_active as
          | number
          | null
          | undefined,
        duration_processing: (l as { duration_processing?: unknown }).duration_processing as
          | number
          | null
          | undefined,
        need_processing: (l as { need_processing?: unknown }).need_processing as
          | boolean
          | null
          | undefined,
        startChanged: timeChanged,
        staffChanged: lineStaffChanged,
      });
    }

    const linesNeedingWrite = proposedLines.filter((l) => l.startChanged || l.staffChanged);

    if (linesNeedingWrite.length) {
      try {
        assertBatchInternalStaffSlotsFree(
          proposedLines.map((l) => ({
            staffId: l.staff_id,
            startTime: l.start_time,
            durationMinutes: l.duration_minutes,
            duration_active: l.duration_active,
            duration_processing: l.duration_processing,
            need_processing: l.need_processing,
          })),
        );
      } catch (e) {
        if (isStaffSlotConflictOrDbError(e)) {
          return NextResponse.json({ error: STAFF_SLOT_CONFLICT_MESSAGE }, { status: 409 });
        }
        throw e;
      }

      const scheduleMap = await fetchStaffScheduleForSalon(supabaseAdmin, salonId);
      const opIsoDate = isoDateFromAgendaStartTime(toNoZ(newStart));
      const staffIdsForOp = [
        ...new Set(
          proposedLines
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

      for (const l of proposedLines) {
        if (l.staff_id == null) continue;
        if (!l.startChanged && !l.staffChanged) continue;

        await assertStaffScheduledForStartTime({
          supabase: supabaseAdmin,
          salonId,
          staffId: l.staff_id,
          startTime: l.start_time,
          durationMinutes: l.duration_minutes,
          scheduleMap,
          operationalSnapshot,
          operationalIsoDate: opIsoDate ?? undefined,
        });

        const lineEnd = computeLineEndTime(l.start_time, l.duration_minutes);
        if (
          !staffSlotWarning &&
          (await findStaffSlotOverlap({
            supabase: supabaseAdmin,
            salonId,
            staffId: l.staff_id,
            startTime: l.start_time,
            endTime: lineEnd,
            durationMinutes: l.duration_minutes,
            duration_active: l.duration_active,
            duration_processing: l.duration_processing,
            need_processing: l.need_processing,
            excludeAppointmentId: appointmentId,
            excludeLineId: l.id,
          }))
        ) {
          staffSlotWarning = STAFF_SLOT_CONFLICT_MESSAGE;
        }
      }
    }

    if (!lineRows?.length && (timeChanged || staffChanged) && staffNorm != null) {
      const endForDuration = newEndInput
        ? newEndInput
        : new Date(
            newStart.getTime() +
              Math.max(clampDurationMinutes(15) * 60_000, oldEnd.getTime() - oldStart.getTime()),
          );
      const durationMs = Math.max(
        clampDurationMinutes(15) * 60_000,
        endForDuration.getTime() - newStart.getTime(),
      );
      const durationMinutes = clampDurationMinutes(Math.round(durationMs / 60_000));
      const headerStart = toNoZ(newStart);

      const scheduleMap = await fetchStaffScheduleForSalon(supabaseAdmin, salonId);
      const opIsoDate = isoDateFromAgendaStartTime(headerStart);
      const operationalSnapshot =
        opIsoDate != null
          ? await fetchOperationalCalendarSnapshot(supabaseAdmin, salonId, opIsoDate, [
              staffNorm,
            ])
          : undefined;

      await assertStaffScheduledForStartTime({
        supabase: supabaseAdmin,
        salonId,
        staffId: staffNorm,
        startTime: headerStart,
        durationMinutes,
        scheduleMap,
        operationalSnapshot,
        operationalIsoDate: opIsoDate ?? undefined,
      });

      const lineEnd = computeLineEndTime(headerStart, durationMinutes);
      if (
        await findStaffSlotOverlap({
          supabase: supabaseAdmin,
          salonId,
          staffId: staffNorm,
          startTime: headerStart,
          endTime: lineEnd,
          excludeAppointmentId: appointmentId,
        })
      ) {
        staffSlotWarning = STAFF_SLOT_CONFLICT_MESSAGE;
      }
    }

    if (lineRows?.length) {
      if (linesNeedingWrite.length) {
        const atomicLines: AppointmentServiceLineAtomicPatch[] = linesNeedingWrite.map((l) => ({
          id: l.id,
          ...(l.startChanged ? { start_time: l.start_time } : {}),
          ...(l.staffChanged ? { staff_id: l.staff_id, staff_id_set: true } : {}),
        }));

        // Header (orari da righe + eventuale customer/notes) nella stessa TX delle righe.
        const computed = computeHeaderFromLines(
          proposedLines.map((l) => ({
            id: l.id,
            start_time: l.start_time,
            duration_minutes: l.duration_minutes,
            staff_id: l.staff_id,
          })),
        );
        const header: AppointmentHeaderAtomicPatch = {
          start_time: computed.start_time,
          end_time: computed.end_time,
          staff_id: computed.staff_id,
          staff_id_set: true,
        };
        if (metaPatch.customer_id !== undefined) {
          header.customer_id = String(metaPatch.customer_id);
        }
        if (metaPatch.notes !== undefined) {
          header.notes = metaPatch.notes as string | null;
        }

        const written = await patchAppointmentServiceLinesAtomic(supabaseAdmin, {
          appointmentId,
          lines: atomicLines,
          header,
        });
        if (!written.ok) {
          return NextResponse.json({ error: written.error.message }, { status: 500 });
        }
        return NextResponse.json({
          ok: true,
          ...(staffSlotWarning ? { warning: staffSlotWarning } : {}),
        });
      }

      // Solo meta (customer/notes), senza cambio orario/staff righe: update header semplice.
      if (Object.keys(metaPatch).length) {
        const { error: metaErr } = await supabaseAdmin
          .from("appointments")
          .update(metaPatch)
          .eq("id", appointmentId);
        if (metaErr) return NextResponse.json({ error: metaErr.message }, { status: 500 });
      }

      const synced = await syncAppointmentHeaderFromDb(supabaseAdmin, appointmentId);
      if (!synced.ok) return NextResponse.json({ error: synced.error.message }, { status: 500 });
      return NextResponse.json({
        ok: true,
        ...(staffSlotWarning ? { warning: staffSlotWarning } : {}),
      });
    }

    if (Object.keys(metaPatch).length) {
      const { error: metaErr } = await supabaseAdmin
        .from("appointments")
        .update(metaPatch)
        .eq("id", appointmentId);
      if (metaErr) return NextResponse.json({ error: metaErr.message }, { status: 500 });
    }

    const headerPatch: Record<string, unknown> = {};
    if (timeChanged) {
      headerPatch.start_time = toNoZ(newStart);
      if (newEndInput) {
        headerPatch.end_time = toNoZ(newEndInput);
      } else {
        const durationMs = Math.max(clampDurationMinutes(15) * 60_000, oldEnd.getTime() - oldStart.getTime());
        headerPatch.end_time = toNoZ(snapToAgendaSlot(new Date(newStart.getTime() + durationMs)));
      }
    } else if (newEndInput) {
      headerPatch.end_time = toNoZ(newEndInput);
    }
    if (staffChanged) headerPatch.staff_id = staffNorm;

    if (Object.keys(headerPatch).length) {
      const { error: hErr } = await supabaseAdmin
        .from("appointments")
        .update(headerPatch)
        .eq("id", appointmentId);
      if (hErr) return NextResponse.json({ error: hErr.message }, { status: 500 });
    }

    return NextResponse.json({
      ok: true,
      ...(staffSlotWarning ? { warning: staffSlotWarning } : {}),
    });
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
    return NextResponse.json(
      { error: "Errore /api/agenda/appointments/[id]", details: errMsg(e) },
      { status: 500 }
    );
  }
}

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ id: string }> }
) {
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

    const { id: idRaw } = await ctx.params;
    const appointmentId = toInt(idRaw);
    if (!appointmentId || appointmentId <= 0) {
      return NextResponse.json({ error: "id appuntamento non valido" }, { status: 400 });
    }

    const { data: appt, error: apptErr } = await supabaseAdmin
      .from("appointments")
      .select("id, status, sale_id, salon_id, source")
      .eq("id", appointmentId)
      .maybeSingle();
    if (apptErr) return NextResponse.json({ error: apptErr.message }, { status: 500 });
    if (!appt) return NextResponse.json({ error: "Appuntamento non trovato" }, { status: 404 });

    const salonId = toInt((appt as { salon_id?: unknown }).salon_id);
    if (!salonId || salonId <= 0) {
      return NextResponse.json({ error: "salon_id appuntamento non valido" }, { status: 500 });
    }

    if (role === "reception") {
      const mySalonId = access.staffSalonId;
      if (!mySalonId || salonId !== mySalonId) {
        return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
      }
    } else if (!access.allowedSalonIds.includes(salonId)) {
      return NextResponse.json({ error: "salon_id non consentito" }, { status: 403 });
    }

    const saleId = (appt as { sale_id?: unknown }).sale_id;
    if (saleId != null && saleId !== "") {
      return NextResponse.json({ error: DELETE_BLOCKED_MESSAGE }, { status: 409 });
    }

    const status = String((appt as { status?: unknown }).status ?? "").trim();
    const source = (appt as { source?: unknown }).source;
    const actorId = authData.user.id;

    // customer_app: soft-cancel + audit (mai hard-delete).
    if (isCustomerAppAppointmentSource(source)) {
      const statusLower = status.toLowerCase();
      if (
        NON_DELETABLE_STATUSES.has(statusLower) ||
        statusLower === "cancelled" ||
        statusLower === "no_show" ||
        statusLower === "noshow"
      ) {
        return NextResponse.json(
          {
            error:
              statusLower === "cancelled"
                ? "Già segnato come annullato."
                : DELETE_BLOCKED_MESSAGE,
          },
          { status: 409 },
        );
      }

      const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc(
        "cancel_appointment_with_audit",
        {
          p_appointment_id: appointmentId,
          p_actor_id: actorId,
          p_reason: "agenda_delete_soft_customer_app",
        },
      );
      if (rpcErr) {
        return NextResponse.json({ error: rpcErr.message }, { status: 500 });
      }
      const rpc = rpcData as { ok?: boolean; error?: string; status?: string } | null;
      if (!rpc?.ok) {
        if (rpc?.error === "not_found") {
          return NextResponse.json({ error: "Appuntamento non trovato" }, { status: 404 });
        }
        return NextResponse.json(
          {
            error:
              rpc?.error === "sale_locked" || rpc?.error === "terminal_status"
                ? DELETE_BLOCKED_MESSAGE
                : CUSTOMER_APP_NO_HARD_DELETE_MESSAGE,
          },
          { status: 409 },
        );
      }
      return NextResponse.json({
        ok: true,
        soft_cancelled: true,
        appointment_id: appointmentId,
        status: "cancelled",
      });
    }

    if (NON_DELETABLE_STATUSES.has(status)) {
      return NextResponse.json({ error: DELETE_BLOCKED_MESSAGE }, { status: 409 });
    }

    const { data: delData, error: delErr } = await supabaseAdmin.rpc(
      "hard_delete_appointment_with_audit",
      {
        p_appointment_id: appointmentId,
        p_actor_id: actorId,
        p_reason: "agenda_hard_delete",
      },
    );
    if (delErr) {
      return NextResponse.json({ error: delErr.message }, { status: 500 });
    }
    const del = delData as { ok?: boolean; error?: string } | null;
    if (!del?.ok) {
      if (del?.error === "not_found") {
        return NextResponse.json({ error: "Appuntamento non trovato" }, { status: 404 });
      }
      if (del?.error === "customer_app_no_hard_delete") {
        return NextResponse.json(
          { error: CUSTOMER_APP_NO_HARD_DELETE_MESSAGE },
          { status: 409 },
        );
      }
      return NextResponse.json({ error: DELETE_BLOCKED_MESSAGE }, { status: 409 });
    }

    return NextResponse.json({ ok: true, deleted: true });
  } catch (e) {
    return NextResponse.json(
      { error: "Errore DELETE /api/agenda/appointments/[id]", details: errMsg(e) },
      { status: 500 }
    );
  }
}
