"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchActiveStaffForSalon } from "@/lib/staffForSalon";
import {
  fetchOperationalCalendarRange,
  fetchOperationalCalendarSnapshot,
  type SalonOperationalDay,
  type StaffDateOverride,
} from "@/lib/salonOperationalCalendar";
import {
  fetchStaffScheduleForSalon,
  type StaffScheduleBySalon,
} from "@/lib/staffSchedule";
import {
  AGENDA_LIST_SELECT,
  normalizeAgendaRows,
  type AgendaAppointment,
} from "@/lib/agenda/agendaContract";
import {
  applyAppointmentLineLocalPatch,
  removeAppointmentLocal,
  upsertAppointmentLocal,
  type AppointmentLineLocalPatch,
} from "@/lib/agenda/patchAgendaAppointmentsLocal";
import {
  clampRangeStartToBaseline,
  fetchOperationalBaselineTs,
} from "@/lib/ops/operationalBaselineClient";
import {
  readAgendaAppointmentsSession,
  writeAgendaAppointmentsSession,
} from "@/lib/agenda/agendaAppointmentsSessionCache";
import { generateWeekDaysFromDate } from "./utils";

type ViewMode = "day" | "week";

type WeekDay = { date: string; label: string };

type UseAgendaDataArgs = {
  supabase: SupabaseClient;
  activeSalonId: number | null;
  isReady: boolean;
  currentDate: string;
  view: ViewMode;
};

export function useAgendaData({
  supabase,
  activeSalonId,
  isReady,
  currentDate,
  view,
}: UseAgendaDataArgs) {
  const [staff, setStaff] = useState<{ id: number; name: string; is_virtual?: boolean }[]>([]);
  const [appointments, setAppointments] = useState<AgendaAppointment[]>(() => {
    if (activeSalonId == null) return [];
    return readAgendaAppointmentsSession(activeSalonId, currentDate, view) ?? [];
  });
  const [loading, setLoading] = useState(() => {
    if (activeSalonId == null) return true;
    return readAgendaAppointmentsSession(activeSalonId, currentDate, view) == null;
  });
  const [staffScheduleByStaffId, setStaffScheduleByStaffId] = useState<StaffScheduleBySalon>(
    () => new Map(),
  );
  const [opSalonDay, setOpSalonDay] = useState<SalonOperationalDay | null>(null);
  const [opStaffOverrides, setOpStaffOverrides] = useState<Map<string, StaffDateOverride>>(
    () => new Map(),
  );
  const [opSalonDaysByDate, setOpSalonDaysByDate] = useState<Map<string, SalonOperationalDay>>(
    () => new Map(),
  );
  const [opStaffOverridesByDate, setOpStaffOverridesByDate] = useState<
    Map<string, Map<string, StaffDateOverride>>
  >(() => new Map());
  /** Invalida load in-flight dopo patch ottimistici / reconcile puntuali. */
  const appointmentsLoadGenRef = useRef(0);

  const weekDays = useMemo(
    () => generateWeekDaysFromDate(currentDate),
    [currentDate],
  );

  const loadStaff = useCallback(
    async (salonId: number) => {
      try {
        const rows = await fetchActiveStaffForSalon(supabase, salonId, "*");
        setStaff((rows as { id: number; name: string }[]) ?? []);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("Errore caricamento staff:", msg || error);
        setStaff([]);
      }
    },
    [supabase],
  );

  const loadAppointments = useCallback(
    async (salonId: number, options?: { silent?: boolean }) => {
      if (!currentDate) return;
      let silent = options?.silent === true;
      const cached = readAgendaAppointmentsSession(salonId, currentDate, view);
      if (cached && !silent) {
        setAppointments(cached);
        setLoading(false);
        // Rinfresco in background senza bloccare la griglia già utilizzabile.
        silent = true;
      } else if (!silent) {
        setLoading(true);
      }
      const loadGen = ++appointmentsLoadGenRef.current;

      let startRange: string;
      let endRange: string;

      if (view === "day") {
        startRange = `${currentDate}T00:00:00`;
        endRange = `${currentDate}T23:59:59`;
      } else {
        startRange = `${weekDays[0].date}T00:00:00`;
        endRange = `${weekDays[6].date}T23:59:59`;
      }

      const baselineTs = await fetchOperationalBaselineTs(supabase);
      if (loadGen !== appointmentsLoadGenRef.current) {
        if (!silent) setLoading(false);
        return;
      }
      const effectiveStart = clampRangeStartToBaseline(startRange, baselineTs);
      if (effectiveStart > endRange) {
        if (loadGen !== appointmentsLoadGenRef.current) {
          if (!silent) setLoading(false);
          return;
        }
        setAppointments([]);
        writeAgendaAppointmentsSession(salonId, currentDate, view, []);
        if (!silent) setLoading(false);
        return;
      }

      const { data: raw, error } = await supabase
        .from("appointments")
        .select(AGENDA_LIST_SELECT)
        .eq("salon_id", salonId)
        .gte("start_time", effectiveStart)
        .lte("start_time", endRange)
        .order("start_time", { ascending: true })
        .order("start_time", {
          foreignTable: "appointment_services",
          ascending: true,
        });

      if (loadGen !== appointmentsLoadGenRef.current) {
        if (!silent) setLoading(false);
        return;
      }

      if (error) {
        console.error("Errore appuntamenti:", error.message || error.code || error);
        if (!cached) setAppointments([]);
        if (!silent) setLoading(false);
        else console.warn("[agenda] refresh appuntamenti:", error.message);
        return;
      }

      const next = normalizeAgendaRows((raw ?? []) as unknown[]);
      setAppointments(next);
      writeAgendaAppointmentsSession(salonId, currentDate, view, next);
      if (!silent) setLoading(false);
    },
    [currentDate, view, supabase, weekDays],
  );

  const patchAppointmentLineLocal = useCallback(
    (appointmentId: number, lineId: number, patch: AppointmentLineLocalPatch) => {
      appointmentsLoadGenRef.current += 1;
      setAppointments((prev) =>
        applyAppointmentLineLocalPatch(prev, appointmentId, lineId, patch),
      );
    },
    [],
  );

  const reloadAppointmentById = useCallback(
    async (appointmentId: number) => {
      if (!Number.isFinite(appointmentId) || appointmentId <= 0) return;
      const loadGen = ++appointmentsLoadGenRef.current;
      const { data: raw, error } = await supabase
        .from("appointments")
        .select(AGENDA_LIST_SELECT)
        .eq("id", appointmentId)
        .maybeSingle();
      if (loadGen !== appointmentsLoadGenRef.current) return;
      if (error) {
        console.warn("[agenda] reload appointment:", error.message);
        return;
      }
      if (!raw) {
        setAppointments((prev) => removeAppointmentLocal(prev, appointmentId));
        return;
      }
      const [normalized] = normalizeAgendaRows([raw as unknown as Record<string, unknown>]);
      if (!normalized) return;
      const day = String(normalized.start_time).slice(0, 10);
      const inView =
        view === "day"
          ? day === currentDate
          : weekDays.some((d) => d.date === day);
      if (!inView) {
        setAppointments((prev) => removeAppointmentLocal(prev, appointmentId));
        return;
      }
      setAppointments((prev) => upsertAppointmentLocal(prev, normalized));
    },
    [supabase, view, currentDate, weekDays],
  );

  const removeAppointmentByIdLocal = useCallback((appointmentId: number) => {
    appointmentsLoadGenRef.current += 1;
    setAppointments((prev) => removeAppointmentLocal(prev, appointmentId));
  }, []);

  const loadOperationalCalendar = useCallback(async () => {
    if (activeSalonId == null || !currentDate) {
      setOpSalonDay(null);
      setOpStaffOverrides(new Map());
      setOpSalonDaysByDate(new Map());
      setOpStaffOverridesByDate(new Map());
      return;
    }

    if (view === "day") {
      const snap = await fetchOperationalCalendarSnapshot(
        supabase,
        activeSalonId,
        currentDate,
      );
      setOpSalonDay(snap.salonDay);
      setOpStaffOverrides(snap.staffOverrides);
      setOpSalonDaysByDate(new Map());
      setOpStaffOverridesByDate(new Map());
      return;
    }

    const from = weekDays[0]?.date;
    const to = weekDays[6]?.date;
    if (!from || !to) return;
    const range = await fetchOperationalCalendarRange(supabase, activeSalonId, from, to);
    setOpSalonDay(null);
    setOpStaffOverrides(new Map());
    setOpSalonDaysByDate(range.salonDaysByDate);
    setOpStaffOverridesByDate(range.staffOverridesByDate);
  }, [activeSalonId, currentDate, view, weekDays, supabase]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (activeSalonId == null) return;
      const m = await fetchStaffScheduleForSalon(supabase, activeSalonId);
      if (!cancelled) setStaffScheduleByStaffId(m);
    })();
    return () => {
      cancelled = true;
    };
  }, [activeSalonId, supabase]);

  useEffect(() => {
    void loadOperationalCalendar();
  }, [loadOperationalCalendar]);

  useEffect(() => {
    if (!isReady) return;
    if (activeSalonId == null) return;

    loadStaff(activeSalonId);
    loadAppointments(activeSalonId);
  }, [isReady, activeSalonId, currentDate, view, loadStaff, loadAppointments]);

  return {
    staff,
    appointments,
    loading,
    staffScheduleByStaffId,
    opSalonDay,
    opStaffOverrides,
    opSalonDaysByDate,
    opStaffOverridesByDate,
    weekDays,
    loadStaff,
    loadAppointments,
    loadOperationalCalendar,
    patchAppointmentLineLocal,
    reloadAppointmentById,
    removeAppointmentByIdLocal,
  };
}
