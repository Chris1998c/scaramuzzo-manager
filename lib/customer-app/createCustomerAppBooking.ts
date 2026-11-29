import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  assertStaffBelongsToSalon,
  resolveAgendaServiceLines,
} from "@/lib/agenda/appointmentServerValidation";
import {
  assertStaffScheduledForStartTime,
  isoDateFromAgendaStartTime,
} from "@/lib/agenda/assertStaffSchedule";
import {
  assertStaffSlotFree,
  computeLineEndTime,
  isStaffSlotConflictFromDbError,
  STAFF_SLOT_CONFLICT_MESSAGE,
} from "@/lib/agenda/assertStaffSlotFree";
import { fetchOperationalCalendarSnapshot } from "@/lib/salonOperationalCalendar";
import { fetchStaffScheduleForSalon } from "@/lib/staffSchedule";
import {
  assertCustomerBookingLinesInternallyFree,
  buildCustomerBookingLines,
  totalDurationMinutesFromLines,
} from "@/lib/customer-app/buildCustomerBookingLines";
import { createAppointmentWithServicesAtomic } from "@/lib/agenda/createAppointmentWithServicesAtomic";
import {
  agendaVisibilityBypassIdsForCustomerComposition,
  fetchCustomerAppCompositionCatalog,
  loadAndEvaluateCustomerBookingPiegaRule,
  normalizeCustomerAppBookingServiceIds,
} from "@/lib/customer-app/customerBookingServiceRules";
import type { ParsedCustomerAppBookingBody } from "@/lib/customer-app/parseCustomerAppBookingBody";

export type CustomerAppBookingServiceDto = {
  service_id: number;
  staff_id: number;
  start_time: string;
  end_time: string;
  duration: number;
  price: number;
};

export type CustomerAppBookingDto = {
  id: number;
  salon_id: number;
  start_time: string;
  end_time: string;
  status: string;
  source: "customer_app";
  notes: string | null;
  services: CustomerAppBookingServiceDto[];
};

export class CustomerAppBookingConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CustomerAppBookingConflictError";
  }
}

export class CustomerAppBookingValidationError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "CustomerAppBookingValidationError";
    this.status = status;
  }
}

export async function createCustomerAppBooking(
  admin: SupabaseClient,
  customerId: string,
  input: ParsedCustomerAppBookingBody,
): Promise<CustomerAppBookingDto> {
  const { salonId, staffId, startTime, notes } = input;

  const compositionCatalog = await fetchCustomerAppCompositionCatalog(admin);
  const normalized = normalizeCustomerAppBookingServiceIds(
    compositionCatalog,
    input.serviceIds,
  );
  if (!normalized.ok) {
    throw new CustomerAppBookingValidationError(normalized.message);
  }
  const serviceIds = normalized.serviceIds;
  const allowWithoutAgendaVisibility =
    agendaVisibilityBypassIdsForCustomerComposition(normalized);

  const piegaRule = await loadAndEvaluateCustomerBookingPiegaRule(admin, serviceIds);
  if (!piegaRule.ok) {
    throw new CustomerAppBookingValidationError(piegaRule.message);
  }

  const staffGate = await assertStaffBelongsToSalon(admin, staffId, salonId);
  if (!staffGate.ok) {
    throw new CustomerAppBookingValidationError(staffGate.error, staffGate.status);
  }

  const resolved = await resolveAgendaServiceLines(admin, salonId, serviceIds, {
    allowWithoutAgendaVisibilityIds: allowWithoutAgendaVisibility,
  });
  if (!resolved.ok) {
    throw new CustomerAppBookingValidationError(resolved.error, resolved.status);
  }

  const normalizedLines: Array<{
    service_id: number;
    staff_id: number;
    duration_minutes: number;
    duration_active: number;
    duration_processing: number;
    need_processing: boolean;
    price: number;
    vat_rate: number;
  }> = [];

  for (const serviceId of serviceIds) {
    const line = resolved.data.get(serviceId);
    if (!line) {
      throw new CustomerAppBookingValidationError(`Servizio non valido (id ${serviceId}).`);
    }
    normalizedLines.push({
      service_id: serviceId,
      staff_id: staffId,
      duration_minutes: line.duration_minutes,
      duration_active: line.duration_active,
      duration_processing: line.duration_processing,
      need_processing: line.need_processing,
      price: line.price,
      vat_rate: line.vat_rate,
    });
  }

  const snappedStart = startTime;
  const scheduleMap = await fetchStaffScheduleForSalon(admin, salonId);
  const opIsoDate = isoDateFromAgendaStartTime(snappedStart);
  const operationalSnapshot =
    opIsoDate != null
      ? await fetchOperationalCalendarSnapshot(admin, salonId, opIsoDate, [staffId])
      : undefined;

  const builtLines = buildCustomerBookingLines(snappedStart, normalizedLines);

  try {
    assertCustomerBookingLinesInternallyFree(builtLines);
  } catch {
    throw new CustomerAppBookingConflictError(STAFF_SLOT_CONFLICT_MESSAGE);
  }

  for (const built of builtLines) {
    await assertStaffScheduledForStartTime({
      supabase: admin,
      salonId,
      staffId: built.staff_id,
      startTime: built.start_time,
      durationMinutes: built.duration_minutes,
      scheduleMap,
      operationalSnapshot,
      operationalIsoDate: opIsoDate ?? undefined,
    });
    await assertStaffSlotFree({
      supabase: admin,
      salonId,
      staffId: built.staff_id,
      startTime: built.start_time,
      endTime: built.end_time,
      durationMinutes: built.duration_minutes,
      duration_active: built.duration_active,
      duration_processing: built.duration_processing,
      need_processing: built.need_processing,
    });
  }

  const headerEndTime = computeLineEndTime(
    builtLines[0].start_time,
    totalDurationMinutesFromLines(builtLines),
  );
  const companionIdSet = new Set(normalized.companionIds);
  const created = await createAppointmentWithServicesAtomic(admin, {
    header: {
      salon_id: salonId,
      customer_id: customerId,
      staff_id: staffId,
      start_time: snappedStart,
      end_time: headerEndTime,
      status: "scheduled",
      source: "customer_app",
      notes,
    },
    lines: builtLines.map((built) => ({
      service_id: built.service_id,
      staff_id: built.staff_id,
      start_time: built.start_time,
      duration_minutes: built.duration_minutes,
      duration_active: built.duration_active,
      duration_processing: built.duration_processing,
      need_processing: built.need_processing,
      price: built.price,
      vat_rate: built.vat_rate,
      is_customer_composition_companion: companionIdSet.has(built.service_id),
    })),
  });
  if (!created.ok) {
    if (isStaffSlotConflictFromDbError(created.error)) {
      throw new CustomerAppBookingConflictError(STAFF_SLOT_CONFLICT_MESSAGE);
    }
    throw created.error;
  }

  const appointmentId = created.appointmentId;
  const { data: headerRow, error: headerErr } = await admin
    .from("appointments")
    .select("start_time, end_time, status, source, notes")
    .eq("id", appointmentId)
    .maybeSingle();
  if (headerErr) {
    throw new Error(headerErr.message);
  }

  return {
    id: appointmentId,
    salon_id: salonId,
    start_time: String(headerRow?.start_time ?? snappedStart),
    end_time: String(headerRow?.end_time ?? headerEndTime),
    status: String(headerRow?.status ?? "scheduled"),
    source: "customer_app",
    notes: headerRow?.notes != null ? String(headerRow.notes) : notes,
    services: builtLines.map((built) => ({
      service_id: built.service_id,
      staff_id: built.staff_id,
      start_time: built.start_time,
      end_time: built.end_time,
      duration: built.duration_minutes,
      price: built.price,
    })),
  };
}
