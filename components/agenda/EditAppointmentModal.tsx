"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { createClient } from "@/lib/supabaseClient";
import { fetchActiveStaffForSalon } from "@/lib/staffForSalon";
import { fetchOperationalCalendarSnapshot } from "@/lib/salonOperationalCalendar";
import {
  filterStaffForOperationalAgendaModal,
  hasAssignedStaffUnavailableWarning,
  staffSelectLabelForOperationalDate,
  STAFF_UNAVAILABLE_UI_MESSAGE,
} from "@/lib/agenda/operationalAgendaUi";
import { fetchStaffScheduleForSalon } from "@/lib/staffSchedule";
import OperationalDayBanner from "@/components/agenda/OperationalDayBanner";
import { useRouter } from "next/navigation";
import {
  X,
  User,
  FlaskConical,
  Banknote,
  Trash2,
  Save,
  Search,
  Scissors,
  Clock3,
  Plus,
  Check,
  ChevronUp,
  ChevronDown,
} from "lucide-react";
import { useActiveSalon } from "@/app/providers/ActiveSalonProvider";
import { agendaGridDayStartLabel, generateHours, SLOT_MINUTES } from "./utils";
import {
  buildSequentialServiceTimeline,
  filterServicesByQuery,
  isServiceCompositionUnchanged,
  numOr,
  resolveGridStartTime,
  timelineEndTimeLabel,
  toStrOrNull,
  totalTimelineMinutes,
} from "@/lib/agenda/appointmentModalForm";
import { useModalFieldTouches } from "@/lib/agenda/appointmentModalSession";
import {
  normalizeStaffId,
  parseLocal,
  snapToAgendaSlot,
  toNoZ,
} from "@/lib/agenda/agendaContract";
import type { AgendaAppointment, AgendaCustomer } from "@/lib/agenda/agendaContract";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { toast } from "sonner";
import { buildClienteSchedeTecnicheHref } from "@/lib/customers/clienteSchedaAppointmentContext";
import {
  canSetAppointmentLifecycleStatus,
  canShowLifecycleActions,
  type AgendaLifecycleTarget,
} from "@/lib/agenda/appointmentLifecycle";
import { agendaStatusMeta } from "@/lib/agenda/agendaStatusMeta";
import CustomerSearchField from "@/components/customers/CustomerSearchField";
import { fetchAgendaServices, type ServiceRow } from "@/lib/servicesCatalog";

interface Props {
  isOpen: boolean;
  close: () => void;
  appointment: AgendaAppointment;
  selectedDay: string;
  /** Dopo salvataggio: `date` = giorno di destinazione (YYYY-MM-DD) se spostato. */
  onUpdated?: (result?: { date?: string }) => void;
}

function isoDateLocal(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function tomorrowISO(): string {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return isoDateLocal(d);
}

function dateFromTsSafe(ts: string): string {
  const s = String(ts || "");
  const day = s.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : "";
}

type EditStaffRow = { id: number | null; name: string };

function safeName(c: AgendaCustomer | null | undefined) {
  const full = `${c?.first_name ?? ""} ${c?.last_name ?? ""}`.trim();
  return full || "Cliente";
}

// prende HH:MM anche se start_time ha secondi/Z
function timeFromTsSafe(ts: string) {
  const s = String(ts || "");
  const parts = s.split("T");
  if (parts.length < 2) return "08:00";
  const t = parts[1] || "";
  return String(t).slice(0, 5) || "08:00";
}

export default function EditAppointmentModal({
  isOpen,
  close,
  appointment,
  selectedDay,
  onUpdated,
}: Props) {
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();
  const { activeSalonId } = useActiveSalon();

  const [staffAll, setStaffAll] = useState<EditStaffRow[]>([]);
  const [staffScheduleMap, setStaffScheduleMap] = useState<
    import("@/lib/staffSchedule").StaffScheduleBySalon
  >(() => new Map());
  const [operationalSnapshot, setOperationalSnapshot] = useState<
    import("@/lib/salonOperationalCalendar").OperationalCalendarSnapshot
  >(() => ({ salonDay: null, staffOverrides: new Map() }));

  const [customerId, setCustomerId] = useState<string>("");
  const [services, setServices] = useState<ServiceRow[]>([]);
  const [selectedServiceIds, setSelectedServiceIds] = useState<number[]>([]);
  /** Collaboratore per servizio (chiave = service_id), come in creazione. */
  const [serviceAssignments, setServiceAssignments] = useState<
    Record<number, string | null>
  >({});
  const [qService, setQService] = useState("");
  const [notes, setNotes] = useState<string>("");
  /** Source of truth submit/UI per data (YYYY-MM-DD). */
  const [selectedAppointmentDate, setSelectedAppointmentDate] = useState<string>("");
  /** Source of truth submit/UI per orario (non usare appointment.start_time dopo init). */
  const [selectedStartTime, setSelectedStartTime] = useState<string>("08:00");
  const seededAppointmentIdRef = useRef<string | number | null>(null);
  const { touchedRef, resetTouches, markStartTimeTouched, markCustomerTouched } =
    useModalFieldTouches();

  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string>("");
  /** Dopo un PATCH lines parziale: invita a riallineare il form al server. */
  const [needsServerReload, setNeedsServerReload] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [lifecycleConfirm, setLifecycleConfirm] = useState<AgendaLifecycleTarget | null>(null);

  function seedServicesFromAppointment(appt: AgendaAppointment) {
    const lines = [...(appt.appointment_services ?? [])].sort((a, b) =>
      String(a.start_time).localeCompare(String(b.start_time)),
    );
    const ids: number[] = [];
    const assignments: Record<number, string | null> = {};
    for (const l of lines) {
      const sid = Number(l.service_id);
      if (!Number.isFinite(sid) || sid <= 0) continue;
      if (ids.includes(sid)) continue;
      ids.push(sid);
      const staff = normalizeStaffId(l.staff_id);
      assignments[sid] = staff != null ? String(staff) : null;
    }
    setSelectedServiceIds(ids);
    setServiceAssignments(assignments);
    setQService("");
  }

  // Stessi slot della griglia giorno (apertura salone → 20:30, step 15m)
  const hours = useMemo(
    () => generateHours(agendaGridDayStartLabel(Number(activeSalonId) || 0), "20:30", SLOT_MINUTES),
    [activeSalonId]
  );

  useEffect(() => {
    if (!isOpen) {
      seededAppointmentIdRef.current = null;
      return;
    }

    setErr("");
    setSaving(false);
    setNeedsServerReload(false);

    if (!appointment) {
      void loadCatalogAndStaff(selectedDay);
      return;
    }
    const apptId = appointment.id;
    const day =
      dateFromTsSafe(appointment.start_time) || selectedDay || isoDateLocal(new Date());
    if (seededAppointmentIdRef.current !== apptId) {
      seededAppointmentIdRef.current = apptId;
      resetTouches();
      setCustomerId(String(appointment.customer_id ?? ""));
      seedServicesFromAppointment(appointment);
      setNotes(String(appointment.notes ?? ""));
      setSelectedAppointmentDate(day);
      setSelectedStartTime(
        resolveGridStartTime(timeFromTsSafe(appointment.start_time), hours),
      );
    }
    void loadCatalogAndStaff(day);
  }, [isOpen, activeSalonId, appointment?.id, selectedDay, resetTouches]);

  const agendaDay =
    selectedAppointmentDate ||
    dateFromTsSafe(appointment?.start_time ?? "") ||
    selectedDay;

  useEffect(() => {
    if (!isOpen || !appointment || hours.length === 0) return;
    if (touchedRef.current.startTime) return;
    setSelectedStartTime((prev) => {
      if (prev && hours.includes(prev)) return prev;
      return resolveGridStartTime(timeFromTsSafe(appointment.start_time), hours);
    });
  }, [hours.length, isOpen, appointment?.id, appointment?.start_time, touchedRef]);

  const handleCustomerSelect = useCallback(
    (id: string) => {
      markCustomerTouched();
      setCustomerId(id);
    },
    [markCustomerTouched],
  );

  async function loadCatalogAndStaff(forDay?: string) {
    if (!activeSalonId) {
      setServices([]);
      setStaffAll([]);
      setStaffScheduleMap(new Map());
      setOperationalSnapshot({ salonDay: null, staffOverrides: new Map() });
      return;
    }

    const day =
      forDay ||
      selectedAppointmentDate ||
      dateFromTsSafe(appointment?.start_time ?? "") ||
      selectedDay;

    try {
      const salonId = Number(activeSalonId);
      const [svcRows, rows, scheduleMap, opSnap] = await Promise.all([
        fetchAgendaServices(supabase, salonId),
        fetchActiveStaffForSalon(supabase, salonId, "id, name"),
        fetchStaffScheduleForSalon(supabase, salonId),
        fetchOperationalCalendarSnapshot(supabase, salonId, day),
      ]);
      setServices(svcRows ?? []);
      setStaffAll((rows as EditStaffRow[]) ?? []);
      setStaffScheduleMap(scheduleMap);
      setOperationalSnapshot(opSnap);
    } catch (error) {
      console.error(error);
      setServices([]);
      setStaffAll([]);
      setStaffScheduleMap(new Map());
      setOperationalSnapshot({ salonDay: null, staffOverrides: new Map() });
    }
  }

  useEffect(() => {
    if (!isOpen || !activeSalonId || !agendaDay) return;
    void fetchOperationalCalendarSnapshot(
      supabase,
      Number(activeSalonId),
      agendaDay,
    ).then(setOperationalSnapshot).catch(() => {
      setOperationalSnapshot({ salonDay: null, staffOverrides: new Map() });
    });
  }, [isOpen, activeSalonId, agendaDay, supabase]);

  const servicesForUi = useMemo(() => {
    const byId = new Map<number, ServiceRow>();
    for (const s of services) byId.set(s.id, s);
    for (const l of appointment?.appointment_services ?? []) {
      const sid = Number(l.service_id);
      if (!Number.isFinite(sid) || sid <= 0 || byId.has(sid)) continue;
      byId.set(sid, {
        id: sid,
        name: String(l.services?.name ?? "Servizio"),
        color_code: String(l.services?.color_code ?? "#a8754f"),
        duration: Number(l.duration_minutes ?? l.services?.duration ?? SLOT_MINUTES),
        need_processing: l.need_processing,
        vat_rate: 22,
        category_id: null,
        price: 0,
      });
    }
    return [...byId.values()].sort((a, b) =>
      String(a.name).localeCompare(String(b.name), "it"),
    );
  }, [services, appointment?.appointment_services]);

  const staffIncludeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const l of appointment?.appointment_services ?? []) {
      if (l.staff_id != null) ids.add(String(l.staff_id));
    }
    for (const v of Object.values(serviceAssignments)) {
      if (v) ids.add(v);
    }
    return ids;
  }, [appointment?.appointment_services, serviceAssignments]);

  const staffForDay = useMemo(() => {
    return filterStaffForOperationalAgendaModal(
      staffAll,
      staffScheduleMap,
      agendaDay,
      operationalSnapshot,
      staffIncludeIds,
    );
  }, [
    staffAll,
    staffScheduleMap,
    agendaDay,
    operationalSnapshot,
    staffIncludeIds,
  ]);

  const staffUnavailableWarning = useMemo(() => {
    return hasAssignedStaffUnavailableWarning(staffIncludeIds, operationalSnapshot);
  }, [staffIncludeIds, operationalSnapshot]);

  const servicesServerKey = useMemo(() => {
    return [...(appointment?.appointment_services ?? [])]
      .sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)))
      .map((l) => `${l.service_id}:${l.staff_id ?? "null"}:${l.duration_minutes}`)
      .join("|");
  }, [appointment?.appointment_services]);

  const pendingReloadFromKeyRef = useRef<string | null>(null);

  function applyServerFormSnapshot(opts?: { clearError?: boolean }) {
    if (!appointment) return;
    resetTouches();
    setCustomerId(String(appointment.customer_id ?? ""));
    seedServicesFromAppointment(appointment);
    setNotes(String(appointment.notes ?? ""));
    setSelectedAppointmentDate(
      dateFromTsSafe(appointment.start_time) || selectedDay || isoDateLocal(new Date()),
    );
    setSelectedStartTime(
      resolveGridStartTime(timeFromTsSafe(appointment.start_time), hours),
    );
    if (opts?.clearError) setErr("");
    setNeedsServerReload(false);
    pendingReloadFromKeyRef.current = null;
  }

  // Dopo PATCH fallito: quando loadAppointments aggiorna le props, riallinea il draft.
  useEffect(() => {
    if (!isOpen || !needsServerReload || !appointment) return;
    if (pendingReloadFromKeyRef.current == null) return;
    if (pendingReloadFromKeyRef.current === servicesServerKey) return;
    applyServerFormSnapshot({ clearError: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- solo fingerprint servizi server
  }, [servicesServerKey, needsServerReload, isOpen, appointment?.id]);

  function defaultStaffForNewService(): string | null {
    if (selectedServiceIds.length) {
      const first = selectedServiceIds[0]!;
      return serviceAssignments[first] ?? null;
    }
    const apptStaff = normalizeStaffId(appointment?.staff_id);
    return apptStaff != null ? String(apptStaff) : null;
  }

  function toggleService(id: number) {
    setSelectedServiceIds((prev) => {
      if (prev.includes(id)) {
        const copy = { ...serviceAssignments };
        delete copy[id];
        setServiceAssignments(copy);
        return prev.filter((x) => x !== id);
      }
      setServiceAssignments((p) => ({
        ...p,
        [id]: defaultStaffForNewService(),
      }));
      return [...prev, id];
    });
  }

  function moveService(id: number, dir: -1 | 1) {
    setSelectedServiceIds((prev) => {
      const idx = prev.indexOf(id);
      if (idx < 0) return prev;
      const next = idx + dir;
      if (next < 0 || next >= prev.length) return prev;
      const copy = [...prev];
      const tmp = copy[idx]!;
      copy[idx] = copy[next]!;
      copy[next] = tmp;
      return copy;
    });
  }

  const serviceTimeline = useMemo(
    () =>
      buildSequentialServiceTimeline({
        currentDate: agendaDay,
        startTime: selectedStartTime,
        serviceIds: selectedServiceIds,
        services: servicesForUi,
        slotMinutes: SLOT_MINUTES,
      }),
    [selectedServiceIds, servicesForUi, agendaDay, selectedStartTime],
  );

  const totalMinutes = useMemo(
    () => totalTimelineMinutes(serviceTimeline),
    [serviceTimeline],
  );

  const previewEndTime = useMemo(
    () => timelineEndTimeLabel(agendaDay, selectedStartTime, totalMinutes),
    [agendaDay, selectedStartTime, totalMinutes],
  );

  const filteredServicesForUi = useMemo(
    () => filterServicesByQuery(servicesForUi, qService),
    [qService, servicesForUi],
  );

  async function updateAppointment() {
    if (!appointment?.id) return;
    if (saving) return;
    if (needsServerReload) {
      setErr("Ricarica i dati dal server prima di riprovare.");
      return;
    }

    setErr("");

    const customer_id = customerId ? String(customerId) : null;
    if (!customer_id) return setErr("Seleziona un cliente valido.");
    if (!agendaDay || !/^\d{4}-\d{2}-\d{2}$/.test(agendaDay)) {
      return setErr("Seleziona una data valida.");
    }
    if (!selectedStartTime) return setErr("Seleziona un orario.");
    if (!selectedServiceIds.length) {
      return setErr("Aggiungi almeno un servizio prima di salvare.");
    }

    const originalDay =
      dateFromTsSafe(appointment.start_time) || selectedDay;
    const dateChanged = agendaDay !== originalDay;
    const statusLower = String(appointment.status ?? "").toLowerCase();
    if (dateChanged && statusLower === "in_sala") {
      return setErr("Appuntamento in sala: spostamento data non consentito.");
    }
    if (dateChanged && appointment.sale_id != null) {
      return setErr("Appuntamento collegato a una vendita: modifica non consentita.");
    }

    setSaving(true);

    try {
      const oldStart = parseLocal(appointment.start_time);
      const newStart = snapToAgendaSlot(
        parseLocal(`${agendaDay}T${selectedStartTime}:00`),
      );
      const deltaMs = newStart.getTime() - oldStart.getTime();
      const timeChanged = deltaMs !== 0;
      const compositionUnchanged = isServiceCompositionUnchanged(
        appointment.appointment_services ?? [],
        selectedServiceIds,
        serviceAssignments,
      );

      const payload: Record<string, unknown> = {
        customer_id,
        notes: notes?.trim() || null,
      };
      if (timeChanged) payload.start_time = toNoZ(newStart);
      // Solo data/orario (o meta): sposta le righe esistenti — non riscrivere da catalogo.
      if (!compositionUnchanged) {
        payload.services = selectedServiceIds.map((sid) => {
          const s = servicesForUi.find((x) => x.id === sid);
          if (!s) {
            throw new Error(`Servizio non disponibile nel catalogo agenda (id ${sid}).`);
          }
          return {
            service_id: sid,
            staff_id: normalizeStaffId(serviceAssignments[sid]),
            duration_minutes: Math.max(SLOT_MINUTES, Number(s.duration ?? SLOT_MINUTES)),
            price: numOr(s.price, 0),
            vat_rate: numOr(s.vat_rate, 22),
          };
        });
      }

      const res = await fetch(`/api/agenda/appointments/${appointment.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        details?: string;
        warning?: string;
        appointment_id?: number;
      };
      if (!res.ok) {
        pendingReloadFromKeyRef.current = servicesServerKey;
        setNeedsServerReload(true);
        throw new Error(json.error || json.details || "Errore salvataggio");
      }
      if (typeof json.warning === "string" && json.warning.trim()) {
        toast.warning(json.warning.trim());
      }

      onUpdated?.({ date: agendaDay });
      close();
    } catch (e: unknown) {
      console.error(e);
      setErr(e instanceof Error ? e.message : "Errore salvataggio");
    } finally {
      setSaving(false);
    }
  }

  function openDeleteConfirm() {
    if (!appointment?.id || saving) return;
    setShowDeleteConfirm(true);
  }

  async function performDeleteAppointment() {
    if (!appointment?.id || saving) return;

    setSaving(true);
    setErr("");

    try {
      const res = await fetch(`/api/agenda/appointments/${appointment.id}`, {
        method: "DELETE",
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        details?: string;
        soft_cancelled?: boolean;
      };
      if (!res.ok) {
        throw new Error(json.error || json.details || "Errore eliminazione");
      }

      setShowDeleteConfirm(false);
      toast.success(
        json.soft_cancelled
          ? "Prenotazione annullata (storico conservato)."
          : "Appuntamento eliminato.",
      );
      onUpdated?.();
      close();
    } catch (e: unknown) {
      console.error(e);
      const msg = e instanceof Error ? e.message : "Errore eliminazione";
      toast.error(msg);
      setErr(msg);
      throw e;
    } finally {
      setSaving(false);
    }
  }

  async function applyLifecycleStatus(target: AgendaLifecycleTarget) {
    if (!appointment?.id) return;
    const gate = canSetAppointmentLifecycleStatus({
      status: appointment.status,
      sale_id: appointment.sale_id,
      target,
    });
    if (!gate.allowed) {
      setErr(gate.reason ?? "Azione non disponibile");
      return;
    }

    setSaving(true);
    setErr("");
    try {
      const res = await fetch(`/api/agenda/appointments/${appointment.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: target }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(json.error || "Errore aggiornamento stato");
      setLifecycleConfirm(null);
      onUpdated?.();
      close();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "Errore aggiornamento stato";
      toast.error(msg);
      setErr(msg);
      throw e;
    } finally {
      setSaving(false);
    }
  }

  async function portaInSala() {
    if (!appointment?.id) return;
    if (saving) return;

    setSaving(true);
    setErr("");

    try {
      const res = await fetch("/api/agenda/porta-in-sala", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appointment_id: Number(appointment.id) }),
      }); 

      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok)
        throw new Error(json?.error || "Errore durante Porta in sala");

      onUpdated?.();
      close();
      router.push(`/dashboard/cassa/${appointment.id}`);
    } catch (e: unknown) {
      console.error(e);
      setErr(e instanceof Error ? e.message : "Errore Porta in sala");
    } finally {
      setSaving(false);
    }
  }

  function goToCash() {
    if (!appointment?.id) return;
    close();
    router.push(`/dashboard/cassa/${appointment.id}`);
  }

  function getClienteIdForSchedeLink(): string | null {
    const fromForm = customerId?.trim() ?? "";
    if (fromForm) return fromForm;
    const aid = appointment?.customer_id;
    if (aid == null || aid === "") return null;
    return String(aid);
  }

  function goToSchedeTecniche() {
    const cid = getClienteIdForSchedeLink();
    if (!cid) {
      toast.error(
        "Nessun cliente collegato a questo appuntamento. Seleziona o crea un cliente nel modulo sopra, salva, poi riprova.",
      );
      return;
    }
    const appointmentId = Number(appointment?.id);
    if (!Number.isInteger(appointmentId) || appointmentId <= 0) {
      toast.error("Appuntamento non valido.");
      return;
    }
    close();
    router.push(buildClienteSchedeTecnicheHref(cid, appointmentId));
  }

  const headerCustomer = appointment?.customers ? safeName(appointment.customers) : "Appuntamento";
  const headerStatus = agendaStatusMeta(appointment?.status);
  const headerTime = selectedStartTime || timeFromTsSafe(appointment?.start_time);

  const status = String(appointment?.status ?? "").toLowerCase();
  const isNoShow = status === "no_show" || status === "noshow";
  const disablePortaInSalaAndCassa =
    status === "done" || status === "cancelled" || isNoShow;
  const showLifecycle = canShowLifecycleActions({
    status: appointment?.status,
    sale_id: appointment?.sale_id,
  });
  const formLocked = disablePortaInSalaAndCassa;
  const dateLocked =
    formLocked || status === "in_sala" || appointment?.sale_id != null;
  const canOpenClienteSchede = Boolean(getClienteIdForSchedeLink());
  const tomorrowDate = tomorrowISO();

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[160] flex items-center justify-center bg-black/65 backdrop-blur-sm p-2 sm:p-2.5">
      <motion.div
        initial={{ opacity: 0, y: 10, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        className="w-full max-w-[19.5rem] sm:max-w-[22rem] max-h-[min(92vh,640px)] rounded-xl border border-white/10 bg-scz-dark shadow-[0_24px_70px_rgba(0,0,0,0.5)] overflow-hidden text-white flex flex-col"
      >
        {/* header */}
        <div className="flex items-start justify-between gap-2 px-3 py-2.5 border-b border-white/10 bg-black/25 shrink-0">
          <div className="min-w-0 space-y-0.5">
            <div className="text-[11px] font-medium text-white/45">
              Appuntamento
            </div>
            <h2 className="text-base sm:text-lg font-bold text-[#f3d8b6] tracking-tight line-clamp-2">
              {headerCustomer}
            </h2>
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] text-white/55">
              <span>
                {agendaDay} · {headerTime}
              </span>
              <span className="w-px h-2.5 bg-white/20" />
              <span
                className={`inline-flex items-center px-1.5 py-0.5 rounded-md text-[9px] font-bold uppercase tracking-wide ${headerStatus.cls}`}
              >
                {headerStatus.label}
              </span>
            </div>
          </div>

          <button
            onClick={close}
            disabled={saving}
            className="rounded-lg p-1 bg-black/40 border border-white/12 text-white/65 hover:bg-black/55 transition shrink-0 disabled:opacity-50"
 aria-label="Chiudi"
 title="Chiudi"
          >
            <X size={15} />
          </button>
        </div>

        {/* quick actions */}
        <div className="px-3 pt-2.5 shrink-0">
          <div className="grid grid-cols-3 gap-1.5">
            <button
              onClick={portaInSala}
              disabled={saving || disablePortaInSalaAndCassa}
              className="inline-flex flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-1 rounded-lg px-2 py-1.5 text-xs leading-tight
 bg-[#0FA958] text-white font-bold
 shadow-[0_6px_20px_rgba(15,169,88,0.18)]
 hover:brightness-110 transition disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <User size={14} className="shrink-0" />
              <span className="text-center">In sala</span>
 </button>

 <button
 type="button"
 onClick={goToSchedeTecniche}
 disabled={saving || !canOpenClienteSchede}
 title={
 canOpenClienteSchede
 ? "Apri scheda cliente e schede tecniche"
 : "Collega un cliente all’appuntamento per aprire le schede"
              }
              className="inline-flex flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-1 rounded-lg px-2 py-1.5 text-xs font-bold bg-black/35 border border-white/12 text-[#f3d8b6] hover:bg-black/45 transition disabled:opacity-50 disabled:cursor-not-allowed leading-tight"
            >
              <FlaskConical size={14} className="shrink-0" />
              <span className="text-center">Scheda</span>
            </button>

            <button
              onClick={goToCash}
              disabled={saving || disablePortaInSalaAndCassa}
              className="inline-flex flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-1 rounded-lg px-2 py-1.5 text-xs font-bold bg-[#f3d8b6] text-[#1A0F0A] hover:opacity-90 transition disabled:opacity-50 disabled:cursor-not-allowed leading-tight"
            >
              <Banknote size={14} className="shrink-0" />
              <span className="text-center">Cassa</span>
            </button>
          </div>

          {err && (
            <div className="mt-2 rounded-lg border border-red-400/20 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-200 space-y-1.5">
 <p>{err}</p>
 {needsServerReload && (
 <button
 type="button"
                  disabled={saving}
                  onClick={() => {
                    onUpdated?.();
                    applyServerFormSnapshot({ clearError: true });
                  }}
                  className="rounded-md px-2 py-1 text-[10px] font-bold uppercase tracking-wide bg-red-500/15 border border-red-400/25 text-red-100 hover:bg-red-500/25 transition disabled:opacity-50"
                >
                  Ricarica dal server
                </button>
              )}
            </div>
          )}

          {showLifecycle && (
            <div className="mt-2 grid grid-cols-2 gap-1.5">
 <button
 type="button"
 disabled={saving}
 onClick={() => setLifecycleConfirm("cancelled")}
                className="rounded-lg px-2 py-1.5 text-[10px] font-bold text-red-200/95 bg-red-500/10 border border-red-400/20 hover:bg-red-500/15 transition disabled:opacity-50"
 >
 Segna come annullato
 </button>
 <button
 type="button"
 disabled={saving}
 onClick={() => setLifecycleConfirm("no_show")}
                className="rounded-lg px-2 py-1.5 text-[10px] font-bold text-amber-100/95 bg-amber-500/10 border border-amber-400/20 hover:bg-amber-500/15 transition disabled:opacity-50"
              >
                Segna come no-show
              </button>
            </div>
          )}
        </div>

        {/* form + servizi */}
        <div className="px-3 py-2.5 space-y-2.5 overflow-y-auto custom-scrollbar flex-1 min-h-0">
          <OperationalDayBanner salonDay={operationalSnapshot.salonDay} />

          {/* Servizi: stesso selettore della creazione (add/remove/reorder + staff) */}
          <div className="rounded-lg bg-black/25 border border-white/10 p-2 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-white/45">
                <Scissors size={12} className="text-[#f3d8b6]/80" />
                Servizi
              </div>
              <div className="flex items-center gap-2 text-[10px] text-white/55 tabular-nums">
                <span className="inline-flex items-center gap-1">
                  <Clock3 size={11} className="text-[#f3d8b6]/80" />
                  {totalMinutes}′
                </span>
                <span className="text-white/30">·</span>
                <span>
                  Fine {previewEndTime}
                </span>
              </div>
            </div>

            <div className="relative">
              <Search
                className="absolute left-2 top-1/2 -translate-y-1/2 text-white/30"
                size={13}
              />
              <input
                value={qService}
                onChange={(e) => setQService(e.target.value)}
                disabled={saving || formLocked || needsServerReload}
                placeholder="Cerca servizio…"
                className="w-full rounded-lg bg-black/40 border border-white/10 pl-7 pr-2 py-1.5 text-[11px] text-white placeholder:text-white/35 outline-none focus:border-[#f3d8b6]/40 focus:ring-1 focus:ring-[#f3d8b6]/25 disabled:opacity-50"
              />
            </div>

            {selectedServiceIds.length > 0 && (
              <div className="space-y-1">
                <div className="text-[9px] font-bold uppercase tracking-wider text-white/35">
                  Selezionati · ordine timeline
                </div>
                <div className="space-y-1 max-h-[7.5rem] overflow-y-auto custom-scrollbar pr-0.5">
                  {serviceTimeline.map((item, idx) => (
                    <div
                      key={`${item.id}-${idx}`}
                      className="flex items-center gap-1 rounded-lg border border-white/10 bg-black/35 px-1.5 py-1"
                    >
                      <div className="flex flex-col shrink-0">
                        <button
                          type="button"
                          disabled={
                            saving || formLocked || needsServerReload || idx === 0
                          }
                          onClick={() => moveService(item.id, -1)}
                          className="p-0.5 text-white/40 hover:text-[#f3d8b6] disabled:opacity-30"
                          aria-label="Sposta su"
                        >
                          <ChevronUp size={12} />
                        </button>
                        <button
                          type="button"
                          disabled={
                            saving ||
                            formLocked ||
                            needsServerReload ||
                            idx === serviceTimeline.length - 1
                          }
                          onClick={() => moveService(item.id, 1)}
                          className="p-0.5 text-white/40 hover:text-[#f3d8b6] disabled:opacity-30"
                          aria-label="Sposta giù"
                        >
                          <ChevronDown size={12} />
                        </button>
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-[11px] font-semibold text-white truncate">
                          {item.name}
                        </p>
                        <p className="text-[9px] font-mono text-white/45">
                          {item.startTime} · {item.duration}′
                        </p>
                      </div>
                      <select
                        value={serviceAssignments[item.id] || ""}
                        disabled={saving || formLocked || needsServerReload}
                        aria-label={`Collaboratore per ${item.name}`}
                        onChange={(e) =>
                          setServiceAssignments((p) => ({
                            ...p,
                            [item.id]: toStrOrNull(e.target.value),
                          }))
                        }
                        className="max-w-[7.5rem] rounded-md bg-black/40 border border-white/10 px-1 py-1 text-[10px] text-[#f3d8b6] outline-none focus:border-[#f3d8b6]/40 disabled:opacity-50"
                      >
                        <option value="">Auto</option>
                        {staffForDay.map((st) =>
                          st.id == null ? null : (
                            <option key={st.id} value={st.id}>
                              {staffSelectLabelForOperationalDate(
                                st.name,
                                st.id,
                                staffScheduleMap,
                                agendaDay,
                                operationalSnapshot,
                              )}
                            </option>
                          ),
                        )}
                      </select>
                      <button
                        type="button"
                        disabled={saving || formLocked || needsServerReload}
                        onClick={() => toggleService(item.id)}
                        className="shrink-0 rounded-md px-1.5 py-1 text-[10px] text-white/45 hover:text-red-300 disabled:opacity-50"
                        aria-label={`Rimuovi ${item.name}`}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {selectedServiceIds.length === 0 && (
              <p className="text-[11px] text-amber-200/85 leading-snug">
                Aggiungi almeno un servizio prima di salvare.
              </p>
            )}

            <div className="grid gap-1 max-h-[9rem] overflow-y-auto custom-scrollbar pr-0.5">
              {filteredServicesForUi.map((s) => {
                const active = selectedServiceIds.includes(s.id);
                const color =
                  String(s.color_code ?? "#a8754f").trim() || "#a8754f";
                return (
                  <div
                    key={s.id}
                    className={`rounded-lg border px-2 py-1.5 flex items-center gap-2 transition-colors ${
                      active
                        ? "bg-scz-dark border-[#f3d8b6]/35"
                        : "bg-black/30 border-white/10 hover:border-white/25"
                    }`}
                  >
                    <button
                      type="button"
                      disabled={saving || formLocked || needsServerReload}
                      onClick={() => toggleService(s.id)}
                      className="flex items-center gap-2 flex-1 min-w-0 text-left disabled:opacity-50"
                    >
                      <div
                        className="w-[3px] h-7 shrink-0 rounded-full"
                        style={{ backgroundColor: color }}
                      />
                      <div className="min-w-0">
                        <p className="text-[11px] font-semibold text-white truncate">
                          {s.name}
                        </p>
                        <p className="text-[9px] text-white/45">{s.duration} min</p>
                      </div>
                    </button>
                    <button
                      type="button"
                      disabled={saving || formLocked || needsServerReload}
                      onClick={() => toggleService(s.id)}
                      className={`rounded-md border px-1.5 py-1 flex items-center justify-center disabled:opacity-50 ${
                        active
                          ? "bg-[#f3d8b6] border-[#f3d8b6] text-black"
                          : "bg-black/40 border-white/15 text-white/65"
                      }`}
                      aria-label={active ? `Rimuovi ${s.name}` : `Aggiungi ${s.name}`}
                    >
                      {active ? <Check size={12} /> : <Plus size={12} />}
                    </button>
                  </div>
                );
              })}
              {filteredServicesForUi.length === 0 && (
                <div className="text-[10px] text-white/40 py-2 text-center border border-dashed border-white/15 rounded-lg">
                  Nessun servizio trovato.
                </div>
              )}
            </div>

            {staffForDay.length === 0 && (
              <p className="text-[10px] text-amber-200/80">
                Nessun collaboratore disponibile in questo giorno
              </p>
            )}
            {staffUnavailableWarning && (
              <p className="text-[10px] text-amber-200/85">
                {STAFF_UNAVAILABLE_UI_MESSAGE}
              </p>
            )}
          </div>

          {/* Dati appuntamento */}
          <div className="rounded-lg bg-black/25 border border-white/10 p-2">
            <div className="grid grid-cols-1 gap-2">
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-white/45">
 Cliente
 </div>
 <CustomerSearchField
 supabase={supabase}
 enabled={isOpen}
 preloadSalonId={activeSalonId}
 selectedCustomerId={customerId}
 onSelectCustomerId={handleCustomerSelect}
 initialDisplayLabel={headerCustomer}
 disabled={saving || formLocked || needsServerReload}
 variant="compact"
 placeholder="Cerca nome o telefono"
 dropdownZIndexClass="z-[170]"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center justify-between gap-1">
                    <div className="text-[11px] font-medium text-white/45">Data</div>
                    <button
                      type="button"
                      disabled={
                        saving || dateLocked || needsServerReload || agendaDay === tomorrowDate
                      }
                      onClick={() => setSelectedAppointmentDate(tomorrowDate)}
                      className="text-[10px] font-semibold text-[#f3d8b6]/85 hover:text-[#f3d8b6] disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      Domani
                    </button>
                  </div>
                  <input
                    type="date"
                    className="w-full rounded-lg bg-black/40 border border-white/10 px-2 py-2 text-xs text-white outline-none focus:border-[#f3d8b6]/40 focus:ring-1 focus:ring-[#f3d8b6]/25 [color-scheme:dark]"
                    value={agendaDay}
                    disabled={saving || dateLocked || needsServerReload}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (!/^\d{4}-\d{2}-\d{2}$/.test(next)) return;
                      setSelectedAppointmentDate(next);
                    }}
                  />
                </div>
                <div className="space-y-1 min-w-0">
                  <div className="text-[11px] font-medium text-white/45">
                    Orario
                  </div>
                  <select
                    className="w-full rounded-lg bg-black/40 border border-white/10 px-2 py-2 text-xs text-white outline-none focus:border-[#f3d8b6]/40 focus:ring-1 focus:ring-[#f3d8b6]/25"
                    value={selectedStartTime}
                    disabled={saving || formLocked || needsServerReload}
                    onChange={(e) => {
                      markStartTimeTouched();
                      setSelectedStartTime(e.target.value);
                    }}
                  >
                    {hours.map((h) => (
                      <option key={h} value={h}>
                        {h}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-[11px] font-medium text-white/45">
 Note
 </div>
 <textarea
 placeholder="Note…"
                  className="w-full rounded-lg bg-black/40 border border-white/10 px-2.5 py-2 text-xs text-white placeholder:text-white/35 outline-none focus:border-[#f3d8b6]/40 focus:ring-1 focus:ring-[#f3d8b6]/25 resize-none"
                  rows={2}
                  value={notes}
                  disabled={saving || formLocked || needsServerReload}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-1.5 pb-0.5">
            <button
              onClick={updateAppointment}
              disabled={saving || formLocked || needsServerReload}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs bg-[#f3d8b6] text-[#1A0F0A] font-bold hover:opacity-90 transition disabled:opacity-50"
            >
              <Save size={14} />
              Salva
            </button>

            <button
              onClick={openDeleteConfirm}
              disabled={saving}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs bg-red-500/12 text-red-200 border border-red-400/18 font-bold hover:bg-red-500/18 transition disabled:opacity-50"
 >
 <Trash2 size={14} />
 Elimina
 </button>
 </div>
 </div>
 </motion.div>

 <ConfirmDialog
 isOpen={showDeleteConfirm}
 onClose={() => {
 if (!saving) setShowDeleteConfirm(false);
 }}
 onConfirm={performDeleteAppointment}
 title="Elimina appuntamento"
 description="Vuoi eliminare questo appuntamento? L'operazione non può essere annullata."
 confirmLabel="Elimina"
 variant="danger"
 loading={saving}
 />

 <ConfirmDialog
 isOpen={lifecycleConfirm === "cancelled"}
 onClose={() => {
 if (!saving) setLifecycleConfirm(null);
 }}
 onConfirm={() => applyLifecycleStatus("cancelled")}
 loading={saving}
 title="Segna come annullato"
 description="L'appuntamento resterà in agenda come annullato e non occuperà più la disponibilità del collaboratore."
 confirmLabel="Segna come annullato"
 variant="danger"
 />
 <ConfirmDialog
 isOpen={lifecycleConfirm === "no_show"}
 onClose={() => {
 if (!saving) setLifecycleConfirm(null);
 }}
 onConfirm={() => applyLifecycleStatus("no_show")}
 loading={saving}
 title="Segna come no-show"
 description="Il cliente non si è presentato. L'appuntamento resterà tracciato come no-show."
 confirmLabel="Segna come no-show"
 variant="danger"
      />
    </div>
  );
}
