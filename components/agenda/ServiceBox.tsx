"use client";

import React from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { motion, useMotionValue, useTransform } from "framer-motion";
import { useMemo, useRef, useState, useEffect, useCallback, useId } from "react";
import { createClient } from "@/lib/supabaseClient";
import { SLOT_MINUTES, timeFromTs } from "./utils";
import { useAgendaSlotPx } from "./AgendaSlotPxContext";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  canSetAppointmentLifecycleStatus,
  canShowLifecycleActions,
  type AgendaLifecycleTarget,
} from "@/lib/agenda/appointmentLifecycle";
import { agendaStatusMeta } from "@/lib/agenda/agendaStatusMeta";
import {
  agendaLaneBoxGeometry,
  agendaMinutesFromStartTime,
  computeAgendaBoxLayout,
  resolveAgendaLineVisualSegments,
} from "@/lib/agenda/agendaBoxLayout";
import { isAgendaAppointmentActionsLine } from "@/lib/agenda/agendaGridDisplay";
import {
  commitLinePatch,
  type AgendaServiceLine,
  parseLocal,
  snapToAgendaSlot,
  toNoZ,
  normalizeStaffId,
} from "@/lib/agenda/agendaContract";
import type { AgendaAppointment } from "@/lib/agenda/agendaContract";
import {
  createAppointmentLineMutator,
  type LineMutatePatch,
} from "@/lib/agenda/appointmentLineSaveQueue";
import { buildClienteSchedeTecnicheHref } from "@/lib/customers/clienteSchedaAppointmentContext";
import {
  setAgendaActionsMenuOpenId,
  subscribeAgendaActionsMenu,
} from "@/lib/agenda/agendaActionsMenuExclusive";
import {
  formatServiceBoxCustomerName,
  formatServiceBoxCustomerTooltip,
} from "@/lib/agenda/serviceBoxCustomerTooltip";
import ClientTimelinePanel from "@/app/dashboard/clienti/[id]/ClientTimelinePanel";

/** Altezza minima card: ~1.35 slot o 56px — leggibilità senza blocchi enormi. */
const CARD_MIN_HEIGHT_SLOTS = 1.35;
const CARD_COMPACT_BREAK_PX = 84;

function accentToTintCss(hex: string): { soft: string; edge: string } {
  const h = String(hex || "")
    .replace("#", "")
    .trim()
    .slice(0, 6);
  if (!/^[0-9a-fA-F]{6}$/.test(h)) {
    return { soft: "rgba(168,117,79,0.12)", edge: "rgba(168,117,79,0.45)" };
  }
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return {
    soft: `rgba(${r},${g},${b},0.11)`,
    edge: `rgba(${r},${g},${b},0.42)`,
  };
}

function toIdStr(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  return String(v);
}

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n));
}

type LineLocalPatchFn = (args: {
  appointmentId: number;
  lineId: number;
  patch: {
    start_time?: string;
    staff_id?: number | null;
    duration_minutes?: number;
  };
}) => void;

interface Props {
  appointment: AgendaAppointment;
  line: AgendaServiceLine;
  hours: string[];
  onClick?: () => void;
  /** Reload/reconcile (lifecycle, porta in sala). Non usare per drag riuscito. */
  onUpdated?: () => void;
  /** Patch ottimistico della sola riga (drag/resize). */
  onLineLocalPatch?: LineLocalPatchFn;
  enableHorizontal?: boolean;
  colWidth: number;
  columnIndex: number;
  columnsCount: number;
  gridHeightPx: number;
  columnStaffId: string | null;
  staffOrder: (string | null)[];
  laneIndex?: number;
  laneCount?: number;
  isHighlighted?: boolean;
  onAgendaDragColumnChange?: (columnIndex: number | null) => void;
  onAgendaDragSlotChange?: (hourRowIndex: number | null) => void;
  agendaContextDay?: string | null;
}

function serviceBoxPropsEqual(prev: Props, next: Props): boolean {
  if (prev.line.id !== next.line.id) return false;
  if (prev.appointment.id !== next.appointment.id) return false;
  if (prev.isHighlighted !== next.isHighlighted) return false;
  if (prev.colWidth !== next.colWidth) return false;
  if (prev.columnIndex !== next.columnIndex) return false;
  if (prev.columnsCount !== next.columnsCount) return false;
  if (prev.gridHeightPx !== next.gridHeightPx) return false;
  if (prev.laneIndex !== next.laneIndex) return false;
  if (prev.laneCount !== next.laneCount) return false;
  if (prev.enableHorizontal !== next.enableHorizontal) return false;
  if (prev.columnStaffId !== next.columnStaffId) return false;
  if (prev.agendaContextDay !== next.agendaContextDay) return false;
  if (prev.line.start_time !== next.line.start_time) return false;
  if (prev.line.duration_minutes !== next.line.duration_minutes) return false;
  if (prev.line.duration_active !== next.line.duration_active) return false;
  if (prev.line.duration_processing !== next.line.duration_processing) return false;
  if (prev.line.need_processing !== next.line.need_processing) return false;
  if (prev.appointment.status !== next.appointment.status) return false;
  if (prev.appointment.customers?.first_name !== next.appointment.customers?.first_name) {
    return false;
  }
  if (prev.appointment.customers?.last_name !== next.appointment.customers?.last_name) {
    return false;
  }
  if ((prev.appointment.customers?.phone ?? null) !== (next.appointment.customers?.phone ?? null)) {
    return false;
  }
  if (
    (prev.appointment.appointment_services?.length ?? 0) !==
    (next.appointment.appointment_services?.length ?? 0)
  ) {
    return false;
  }
  if (prev.hours !== next.hours) return false;
  if (prev.staffOrder.length !== next.staffOrder.length) return false;
  for (let i = 0; i < prev.staffOrder.length; i++) {
    if (prev.staffOrder[i] !== next.staffOrder[i]) return false;
  }
  return true;
}

function ServiceBox({
  appointment,
  line,
  hours,
  onClick,
  onUpdated,
  onLineLocalPatch,
  enableHorizontal = false,
  colWidth,
  columnIndex,
  columnsCount,
  gridHeightPx,
  columnStaffId,
  staffOrder,
  laneIndex = 0,
  laneCount = 1,
  isHighlighted = false,
  onAgendaDragColumnChange,
  onAgendaDragSlotChange,
  agendaContextDay: _agendaContextDay = null,
}: Props) {
  const slotPx = useAgendaSlotPx();
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();
  const cardSurfaceRef = useRef<HTMLDivElement | null>(null);
  const lastDragColRef = useRef<number | null>(null);
  const lastDragSlotRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const onLineLocalPatchRef = useRef(onLineLocalPatch);
  onLineLocalPatchRef.current = onLineLocalPatch;
  const mutatorRef = useRef<ReturnType<typeof createAppointmentLineMutator> | null>(null);
  /** Base per il prossimo drag/resize anche prima del re-render React. */
  const visualLineRef = useRef({
    start_time: line.start_time,
    staff_id: line.staff_id ?? null,
    duration_minutes: Math.max(
      SLOT_MINUTES,
      Number(line.duration_minutes ?? line.services?.duration ?? SLOT_MINUTES),
    ),
  });

  const [checkingIn, setCheckingIn] = useState(false);
  const [openActions, setOpenActions] = useState(false);
  const actionsMenuId = `service-line-${line.id}`;
  const [lifecycleConfirm, setLifecycleConfirm] = useState<AgendaLifecycleTarget | null>(null);
  const [lifecycleSaving, setLifecycleSaving] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [saving, setSaving] = useState(false);
  const customerNameRef = useRef<HTMLHeadingElement | null>(null);
  const [customerTooltipOpen, setCustomerTooltipOpen] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [customerTooltipPos, setCustomerTooltipPos] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const customerTooltipId = useId();

  const x = useMotionValue(0);
  const y = useMotionValue(0);

  useEffect(() => {
    x.set(0);
    y.set(0);
  }, [line.id, line.start_time, line.duration_minutes, line.staff_id, x, y]);

  useEffect(() => {
    return subscribeAgendaActionsMenu((openId) => {
      if (openId !== actionsMenuId) setOpenActions(false);
    });
  }, [actionsMenuId]);

  useEffect(() => {
    if (!timelineOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTimelineOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [timelineOpen]);

  useEffect(() => {
    const appointmentId = Number(appointment.id);
    const lineId = Number(line.id);
    const initialDuration = Math.max(
      SLOT_MINUTES,
      Number(line.duration_minutes ?? line.services?.duration ?? SLOT_MINUTES),
    );
    visualLineRef.current = {
      start_time: line.start_time,
      staff_id: line.staff_id ?? null,
      duration_minutes: initialDuration,
    };
    const mutator = createAppointmentLineMutator({
      appointmentId,
      applyLocal: (patch: LineMutatePatch) => {
        const cur = visualLineRef.current;
        visualLineRef.current = {
          start_time: patch.start_time ?? cur.start_time,
          staff_id: patch.staff_id !== undefined ? patch.staff_id : cur.staff_id,
          duration_minutes:
            patch.duration_minutes !== undefined
              ? patch.duration_minutes
              : cur.duration_minutes,
        };
        onLineLocalPatchRef.current?.({
          appointmentId,
          lineId,
          patch,
        });
      },
      commit: async (patch) =>
        commitLinePatch(supabase, {
          appointmentId,
          lineId,
          patch,
        }),
      onError: (message) => toast.error(message),
      onWarning: (message) => toast.warning(message),
    });
    mutator.setServerSnapshot({
      start_time: line.start_time,
      staff_id: line.staff_id ?? null,
      duration_minutes: initialDuration,
    });
    mutatorRef.current = mutator;
    const unsub = mutator.subscribeSyncing(setSaving);
    return () => {
      unsub();
      if (mutatorRef.current === mutator) mutatorRef.current = null;
    };
    // Snapshot iniziale / identità riga: sync da props sotto se non syncing.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ricrea solo su cambio riga/appuntamento
  }, [appointment.id, line.id, supabase]);

  const { topPx: topBase, heightPx: height, durationMin } = computeAgendaBoxLayout({
    line,
    appointment,
    hours,
    slotPx,
  });

  const visualSegments = useMemo(
    () => resolveAgendaLineVisualSegments(line),
    [
      line.duration_minutes,
      line.duration_active,
      line.duration_processing,
      line.need_processing,
    ],
  );
  const hasFreeProcessingSegment = visualSegments.some((s) => s.kind === "free");
  const stackZ = useMemo(() => {
    if (dragging) return 85;
    return 20 + Math.min(800, agendaMinutesFromStartTime(line.start_time));
  }, [dragging, line.start_time]);

  const startTime = timeFromTs(line.start_time);
  const startIndex = hours.indexOf(startTime);
  const safeStartIndex = startIndex >= 0 ? startIndex : 0;
  const compact = height < CARD_COMPACT_BREAK_PX;

  const gridH = Math.max(0, Number(gridHeightPx) || 0);
  const minY = -topBase;
  const maxY = Math.max(minY, gridH - height - topBase);

  const w = Math.max(140, Number(colWidth) || 260);
  const minX = -columnIndex * w;
  const maxX = Math.max(0, columnsCount - 1 - columnIndex) * w;

  const dragLimitsRef = useRef({
    minY: 0,
    maxY: 0,
    minX: 0,
    maxX: 0,
    w: 260,
    slotPx: 26,
    enableHorizontal: false,
  });
  dragLimitsRef.current = { minY, maxY, minX, maxX, w, slotPx, enableHorizontal };

  const ghostOffsetX = useTransform(x, (latest) => {
    const L = dragLimitsRef.current;
    if (!L.enableHorizontal) return 0;
    const cx = clamp(latest, L.minX, L.maxX);
    const sx = clamp(Math.round(cx / L.w) * L.w, L.minX, L.maxX);
    return sx - latest;
  });
  const ghostOffsetY = useTransform(y, (latest) => {
    const L = dragLimitsRef.current;
    const cy = clamp(latest, L.minY, L.maxY);
    const sy = clamp(Math.round(cy / L.slotPx) * L.slotPx, L.minY, L.maxY);
    return sy - latest;
  });

  const { left: boxLeft, width: boxWidth } = agendaLaneBoxGeometry({
    columnWidth: w,
    laneIndex: Number(laneIndex) || 0,
    laneCount: Number(laneCount) || 1,
  });

  const customerName = formatServiceBoxCustomerName(appointment.customers);
  const customerTooltip = formatServiceBoxCustomerTooltip(appointment.customers);

  const updateCustomerTooltipPos = useCallback(() => {
    const el = customerNameRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setCustomerTooltipPos({
      left: Math.min(Math.max(8, r.left + r.width / 2), window.innerWidth - 8),
      top: Math.max(8, r.top - 8),
    });
  }, []);

  const showCustomerTooltip = useCallback(() => {
    updateCustomerTooltipPos();
    setCustomerTooltipOpen(true);
  }, [updateCustomerTooltipPos]);

  const hideCustomerTooltip = useCallback(() => {
    setCustomerTooltipOpen(false);
  }, []);

  useEffect(() => {
    if (!customerTooltipOpen) return;
    const onScrollOrResize = () => updateCustomerTooltipPos();
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [customerTooltipOpen, updateCustomerTooltipPos]);

  const svcName = String(line.services?.name ?? "Servizio").trim() || "Servizio";
  const accentColor = String(line.services?.color_code || "").trim() || "#a8754f";
  const accentTint = useMemo(() => accentToTintCss(accentColor), [accentColor]);
  const meta = agendaStatusMeta(appointment.status);

  /** Azioni a livello appuntamento solo sul blocco primario (evita duplicati multi-servizio). */
  const showAppointmentActions = isAgendaAppointmentActionsLine(appointment, line.id);

  const isInSala = appointment.status === "in_sala";
  const isDone = appointment.status === "done";
  const isCancelled = appointment.status === "cancelled";
  const isNoShow =
    appointment.status === "no_show" || appointment.status === "noshow";
  /** done / cancelled / no_show: niente drag, resize o azioni operative. */
  const isReadOnlyCard = isDone || isCancelled || isNoShow;
  const isTerminalVisual = isReadOnlyCard;
  const showLifecycle =
    showAppointmentActions &&
    canShowLifecycleActions({
      status: appointment.status,
      sale_id: appointment.sale_id,
    });

  const hasStaff = line.staff_id != null;

  const startLabel = timeFromTs(line.start_time);
  const durationLabel = `${Math.round(durationMin)} min`;

  function pulseDragSnap() {
    const el = cardSurfaceRef.current;
    if (!el || typeof el.animate !== "function") return;
    el.animate(
      [
        { transform: "scale(1.02)" },
        { transform: "scale(1.045)" },
        { transform: "scale(1.02)" },
      ],
      { duration: 240, easing: "cubic-bezier(0.33, 1.18, 0.64, 1)" }
    );
  }

  const lineDurationMinutes = useMemo(() => durationMin, [durationMin]);

  useEffect(() => {
    const mutator = mutatorRef.current;
    if (!mutator || mutator.isSyncing()) return;
    visualLineRef.current = {
      start_time: line.start_time,
      staff_id: line.staff_id ?? null,
      duration_minutes: lineDurationMinutes,
    };
    mutator.setServerSnapshot({
      start_time: line.start_time,
      staff_id: line.staff_id ?? null,
      duration_minutes: lineDurationMinutes,
    });
  }, [line.start_time, line.staff_id, lineDurationMinutes]);

  async function applyLifecycleStatus(target: AgendaLifecycleTarget) {
    if (!appointment?.id) return;
    const gate = canSetAppointmentLifecycleStatus({
      status: appointment.status,
      sale_id: appointment.sale_id,
      target,
    });
    if (!gate.allowed) {
      toast.error(gate.reason ?? "Azione non disponibile");
      return;
    }

    setLifecycleSaving(true);
    setOpenActions(false);
    try {
      const res = await fetch(`/api/agenda/appointments/${appointment.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: target }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(json.error || "Errore aggiornamento stato");
      toast.success(target === "cancelled" ? "Segnato come annullato" : "Segnato come no-show");
      onUpdated?.();
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Errore aggiornamento stato");
    } finally {
      setLifecycleSaving(false);
      setLifecycleConfirm(null);
    }
  }

  async function handlePortaInSala() {
    if (!appointment?.id) return;
    if (isTerminalVisual) return;
    setOpenActions(false);
    setCheckingIn(true);
    try {
      const res = await fetch("/api/agenda/porta-in-sala", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appointment_id: Number(appointment.id) }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((json as { error?: string })?.error || "Errore durante Porta in sala");
      onUpdated?.();
      router.push(`/dashboard/cassa/${appointment.id}`);
    } catch (e: unknown) {
      console.error(e);
      toast.error(e instanceof Error ? e.message : "Errore durante Porta in sala");
    } finally {
      setCheckingIn(false);
    }
  }

  const resizeServiceBySlots = useCallback(
    async (slotsChanged: number) => {
      if (isReadOnlyCard) return;
      const baseDuration = visualLineRef.current.duration_minutes;
      const newDurationMinutes = baseDuration + slotsChanged * SLOT_MINUTES;
      if (newDurationMinutes < SLOT_MINUTES) return;
      const mutator = mutatorRef.current;
      if (!mutator) return;
      await mutator.mutate({ duration_minutes: newDurationMinutes });
    },
    [isReadOnlyCard],
  );

  function currentColIndex(): number {
    const current = toIdStr(visualLineRef.current.staff_id ?? columnStaffId ?? line.staff_id);
    const idx = staffOrder.findIndex((s) => toIdStr(s) === current);
    return idx >= 0 ? idx : columnIndex;
  }

  function staffIdByVisualIndex(idx: number): number | null {
    if (!staffOrder.length) return null;
    const safe = clamp(idx, 0, staffOrder.length - 1);
    return normalizeStaffId(staffOrder[safe]);
  }

  const applyDragResult = useCallback(async (slotDelta: number, colDelta: number, offsetY: number) => {
    if (isReadOnlyCard) {
      x.set(0);
      y.set(0);
      return;
    }
    const needStaffMove = enableHorizontal && colDelta !== 0 && staffOrder.length > 0;
    const needTimeMove = slotDelta !== 0;

    if (!needStaffMove && !needTimeMove) {
      x.set(0);
      y.set(0);
      return;
    }

    const patch: { start_time?: string; staff_id?: number | null } = {};
    if (needStaffMove) {
      const from = currentColIndex();
      const to = from + colDelta;
      patch.staff_id = staffIdByVisualIndex(to);
    }
    if (needTimeMove) {
      const s0 = parseLocal(visualLineRef.current.start_time);
      const deltaMin = slotDelta * SLOT_MINUTES;
      patch.start_time = toNoZ(snapToAgendaSlot(new Date(s0.getTime() + deltaMin * 60_000)));
    }
    if (process.env.NODE_ENV !== "production") {
      console.log("[agenda drag end]", {
        lineId: line.id,
        oldStart: visualLineRef.current.start_time,
        offsetY,
        slotPx,
        slotDelta,
        newStart: patch.start_time,
        patch,
      });
    }

    x.set(0);
    y.set(0);
    const mutator = mutatorRef.current;
    if (!mutator) return;
    await mutator.mutate(patch);
  }, [
    enableHorizontal,
    staffOrder,
    columnIndex,
    columnStaffId,
    w,
    slotPx,
    line.start_time,
    line.id,
    line.staff_id,
    x,
    y,
    isReadOnlyCard,
  ]);

  // Durante PATCH in volo il box resta trascinabile: seq token ignora risposte stale.
  const canDrag = !isReadOnlyCard && !resizing;
  const canResize = !isReadOnlyCard && !dragging;

  return (
    <motion.div
      className={[
        "absolute rounded-xl select-none",
        isReadOnlyCard ? "touch-auto" : "touch-none",
        isReadOnlyCard
          ? "cursor-default"
          : dragging
            ? "cursor-grabbing"
            : "cursor-grab",
        saving ? "opacity-90" : "",
      ].join(" ")}
      style={{
        top: topBase,
        height,
        left: boxLeft,
        width: boxWidth,
        zIndex: dragging || saving ? 20 : stackZ,
        x,
        y,
      }}
      drag={canDrag ? (enableHorizontal ? true : "y") : false}
      dragListener={canDrag && !openActions && !resizing}
      dragMomentum={false}
      dragElastic={0}
      dragConstraints={{
        top: minY,
        bottom: maxY,
        left: enableHorizontal ? minX : 0,
        right: enableHorizontal ? maxX : 0,
      }}
      onDragStart={() => {
        if (!canDrag) return;
        setOpenActions(false);
        setDragging(true);
        lastDragColRef.current = null;
        lastDragSlotRef.current = null;
        if (onAgendaDragColumnChange && enableHorizontal) {
          lastDragColRef.current = columnIndex;
          onAgendaDragColumnChange(columnIndex);
        }
        if (onAgendaDragSlotChange) {
          lastDragSlotRef.current = safeStartIndex;
          onAgendaDragSlotChange(safeStartIndex);
        }
      }}
      onDrag={(_, info) => {
        const oy = info.offset.y;
        const cy = clamp(oy, minY, maxY);
        y.set(cy);
        if (enableHorizontal) {
          const ox = info.offset.x;
          const cx = clamp(ox, minX, maxX);
          x.set(cx);
          if (onAgendaDragColumnChange) {
            const tc = clamp(columnIndex + Math.round(cx / w), 0, columnsCount - 1);
            if (lastDragColRef.current !== tc) {
              lastDragColRef.current = tc;
              onAgendaDragColumnChange(tc);
              pulseDragSnap();
            }
          }
        } else {
          x.set(0);
        }
        if (onAgendaDragSlotChange) {
          const ts = clamp(
            safeStartIndex + Math.round(cy / slotPx),
            0,
            Math.max(0, hours.length - 1)
          );
          if (lastDragSlotRef.current !== ts) {
            lastDragSlotRef.current = ts;
            onAgendaDragSlotChange(ts);
            pulseDragSnap();
          }
        }
      }}
      onDragEnd={async (_, info) => {
        onAgendaDragColumnChange?.(null);
        onAgendaDragSlotChange?.(null);
        lastDragColRef.current = null;
        lastDragSlotRef.current = null;

        const rawY = Number(info.offset.y) || 0;
        const rawX = enableHorizontal ? Number(info.offset.x) || 0 : 0;
        if (Math.abs(rawY) > 8 || (enableHorizontal && Math.abs(rawX) > 8)) {
          suppressClickRef.current = true;
        }
        const sy = clamp(
          Math.round(clamp(rawY, minY, maxY) / slotPx) * slotPx,
          minY,
          maxY
        );
        const sx = enableHorizontal
          ? clamp(Math.round(clamp(rawX, minX, maxX) / w) * w, minX, maxX)
          : 0;
        y.set(sy);
        x.set(sx);
        setDragging(false);
        const slotDelta = Math.round(sy / slotPx);
        const colDelta = enableHorizontal ? Math.round(sx / w) : 0;
        await applyDragResult(slotDelta, colDelta, rawY);
      }}
      onClick={() => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          return;
        }
        if (dragging || resizing || saving) return;
        onClick?.();
      }}
      title={isReadOnlyCard ? "Appuntamento chiuso — clic per dettagli" : undefined}
    >
      {dragging && !saving && (
        <motion.div
          aria-hidden
          className="absolute inset-0 z-[1] rounded-xl pointer-events-none border border-dashed border-white/25"
          style={{ x: ghostOffsetX, y: ghostOffsetY }}
        />
      )}
      <div
        ref={cardSurfaceRef}
        className={[
          "relative z-[2] h-full w-full overflow-visible rounded-xl transition-[opacity,box-shadow] duration-200",
          "border border-white/[0.08] shadow-sm",
          hasFreeProcessingSegment ? "bg-transparent" : "bg-[#14100e]",
          dragging && !saving ? "ring-1 ring-white/25" : "",
          isHighlighted ? "ring-2 ring-[#f3d8b6]" : "ring-1 ring-white/10",
          isInSala && !isHighlighted ? "ring-1 ring-emerald-500/40" : "",
          isDone ? "opacity-75" : "",
          isCancelled || isNoShow ? "opacity-55 grayscale" : "",
          resizing ? "ring-1 ring-white/30" : "",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <div
          className="absolute inset-0 rounded-xl overflow-hidden flex relative"
          style={{
            boxShadow: `inset 0 0 0 1px ${accentTint.edge}`,
          }}
        >
          {visualSegments.map((seg, i) => (
            <div
              key={`seg-${i}-${seg.kind}-${seg.startOffsetMinutes}`}
              className="absolute left-0 right-0"
 style={{
 top: `${seg.topFraction * 100}%`,
 height: `${seg.heightFraction * 100}%`,
 background:
 seg.kind === "free"
 ? `linear-gradient(105deg, rgba(255,255,255,0.04) 0%, rgba(20,16,14,0.18) 50%, rgba(20,16,14,0.12) 100%)`
 : `linear-gradient(105deg, ${accentTint.soft} 0%, #14100e 42%, #14100e 100%)`,
 opacity: seg.kind === "free" ? 0.55 : 1,
              }}
              aria-hidden
            />
          ))}
          <div
            className="relative z-[1] w-[3px] flex-shrink-0 self-stretch"
            style={{ backgroundColor: accentColor }}
            aria-hidden
          />
          <div className={`relative z-10 flex-1 min-w-0 pl-2 pr-6 ${compact ? "py-1.5" : "py-1.5"}`}>
            <div className="w-full min-w-0 flex flex-col gap-0.5 justify-start">
              <h4
                ref={customerNameRef}
                tabIndex={0}
                aria-describedby={customerTooltipOpen ? customerTooltipId : undefined}
                onMouseEnter={showCustomerTooltip}
                onMouseLeave={hideCustomerTooltip}
                onFocus={showCustomerTooltip}
                onBlur={hideCustomerTooltip}
                className={`font-semibold text-[#f3d8b6] leading-snug line-clamp-2 break-words tracking-tight outline-none focus-visible:ring-1 focus-visible:ring-[#f3d8b6]/50 rounded-sm ${
                  compact ? "text-[12px]" : "text-[14px]"
                }`}
              >
                {customerName}
              </h4>
              <div className={`text-white/[0.88] min-w-0 leading-snug ${compact ? "text-[11px]" : "text-xs"}`}>
                <span className="font-medium line-clamp-2 break-words" title={svcName}>
                  {svcName}
                </span>
              </div>
              <div className="mt-0.5 flex flex-nowrap items-center gap-1.5 min-w-0">
                <span className="min-w-0 truncate text-[11px] font-mono tabular-nums text-white/[0.62]">
                  {startLabel}
                  <span className="opacity-35"> · </span>
                  {durationLabel}
                </span>
                <span className={`shrink-0 text-[9px] font-semibold px-1 py-0.5 rounded-sm ${meta.cls}`}>
                  {meta.label}
                </span>
                {!hasStaff ? (
                  <span className="text-[9px] text-white/40 truncate">Non assegnato</span>
 ) : null}
 </div>
 </div>
 </div>

 {canResize && (
 <div
 role="slider"
 aria-label="Ridimensiona durata"
            tabIndex={0}
            className="absolute bottom-0 left-0 right-0 h-3 cursor-ns-resize z-20 hover:bg-white/[0.06] touch-none"
 onPointerDown={(e) => {
 if (!canResize) return;
 e.preventDefault();
 e.stopPropagation();
 setOpenActions(false);
 setResizing(true);
 const startY = e.clientY;
 const el = e.currentTarget;
 el.setPointerCapture(e.pointerId);
 const onUp = (ev: PointerEvent) => {
 el.releasePointerCapture(ev.pointerId);
 el.removeEventListener("pointermove", onMove);
 el.removeEventListener("pointerup", onUp);
 el.removeEventListener("pointercancel", onUp);
 setResizing(false);
 const dy = ev.clientY - startY;
 const slotsChanged = Math.round(dy / slotPx);
 if (slotsChanged !== 0) void resizeServiceBySlots(slotsChanged);
 };
 const onMove = (ev: PointerEvent) => {
 ev.preventDefault();
 };
 el.addEventListener("pointermove", onMove);
 el.addEventListener("pointerup", onUp);
 el.addEventListener("pointercancel", onUp);
 }}
 />
 )}
 </div>

 {showAppointmentActions ? (
          <DropdownMenu
            open={openActions}
            onOpenChange={(next) => {
              setOpenActions(next);
              setAgendaActionsMenuOpenId(next ? actionsMenuId : null);
            }}
            modal={false}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Azioni appuntamento"
                data-agenda-actions-trigger={actionsMenuId}
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                className="absolute top-1 right-1 z-40 h-6 w-6 flex items-center justify-center rounded-md bg-black/50 border border-white/10 text-white/75 hover:text-[#f3d8b6] transition-colors text-sm leading-none"
              >
                ⋮
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side="bottom"
              align="end"
              sideOffset={4}
              collisionPadding={10}
              className="w-52"
              onCloseAutoFocus={(e) => e.preventDefault()}
              onClick={(e) => e.stopPropagation()}
            >
              {!isReadOnlyCard ? (
                <>
                  <DropdownMenuItem
                    disabled={checkingIn || lifecycleSaving}
                    onSelect={(e) => {
                      e.preventDefault();
                      void handlePortaInSala();
                    }}
                  >
                    {checkingIn ? "Porta in sala…" : "Porta in sala"}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={checkingIn || lifecycleSaving}
                    onSelect={() => {
                      setOpenActions(false);
                      router.push(`/dashboard/cassa/${appointment.id}`);
                    }}
                  >
                    Vai in cassa
                  </DropdownMenuItem>
                </>
              ) : null}
              {showLifecycle ? (
                <>
                  <DropdownMenuItem
                    variant="danger"
                    disabled={lifecycleSaving || checkingIn}
                    onSelect={() => {
                      setOpenActions(false);
                      setLifecycleConfirm("cancelled");
                    }}
                  >
                    Segna come annullato
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    variant="warn"
                    disabled={lifecycleSaving || checkingIn}
                    onSelect={() => {
                      setOpenActions(false);
                      setLifecycleConfirm("no_show");
                    }}
                  >
                    Segna come non presentato
                  </DropdownMenuItem>
                </>
              ) : null}
              <DropdownMenuItem
                onSelect={() => {
                  setOpenActions(false);
                  const cid = appointment.customer_id;
                  if (cid == null || cid === "") {
                    toast.error("Nessun cliente collegato.");
                    return;
                  }
                  router.push(
                    buildClienteSchedeTecnicheHref(String(cid), Number(appointment.id)),
                  );
                }}
              >
                Scheda cliente
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  setOpenActions(false);
                  const cid = appointment.customer_id;
                  if (cid == null || cid === "") {
                    toast.error("Nessun cliente collegato.");
                    return;
                  }
                  setTimelineOpen(true);
                }}
              >
                Storico cliente
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
 </div>

 {showAppointmentActions ? (
 <>
 <ConfirmDialog
 isOpen={lifecycleConfirm === "cancelled"}
 onClose={() => setLifecycleConfirm(null)}
 onConfirm={() => void applyLifecycleStatus("cancelled")}
 title="Segna come annullato"
 description="L'appuntamento resterà in agenda come annullato e non occuperà più la disponibilità del collaboratore."
 confirmLabel="Segna come annullato"
 variant="danger"
 />
 <ConfirmDialog
 isOpen={lifecycleConfirm === "no_show"}
 onClose={() => setLifecycleConfirm(null)}
 onConfirm={() => void applyLifecycleStatus("no_show")}
 title="Segna come non presentato"
 description="Il cliente non si è presentato. L'appuntamento resterà tracciato come no-show."
 confirmLabel="Segna come non presentato"
 variant="danger"
          />
        </>
      ) : null}
      {customerTooltipOpen &&
      customerTooltipPos &&
      !dragging &&
      !resizing &&
      typeof document !== "undefined"
        ? createPortal(
            <div
              id={customerTooltipId}
              role="tooltip"
              className="pointer-events-none fixed z-[200] max-w-[16rem] -translate-x-1/2 -translate-y-full rounded-md border border-white/15 bg-[#1a120e] px-2 py-1 text-[11px] font-medium leading-snug text-[#f3d8b6] shadow-[0_8px_24px_rgba(0,0,0,0.45)]"
              style={{ left: customerTooltipPos.left, top: customerTooltipPos.top }}
            >
              {customerTooltip}
            </div>,
            document.body,
          )
        : null}
      {timelineOpen &&
      appointment.customer_id != null &&
      appointment.customer_id !== "" &&
      typeof document !== "undefined"
        ? createPortal(
            <div
              className="fixed inset-0 z-[175] flex items-center justify-center bg-black/65 backdrop-blur-sm p-3 sm:p-4"
              role="dialog"
              aria-modal="true"
              aria-label="Storico cliente"
              onClick={() => setTimelineOpen(false)}
            >
              <div
                className="w-full max-w-lg max-h-[min(85vh,40rem)] overflow-hidden"
                onClick={(e) => e.stopPropagation()}
              >
                <ClientTimelinePanel
                  customerId={String(appointment.customer_id)}
                  open
                  variant="visits"
                  hideToggle
                  eyebrow="Storico cliente"
                  title={customerName}
                  className="rounded-2xl border border-white/12 bg-scz-dark p-5 space-y-4 shadow-[0_24px_64px_rgba(0,0,0,0.55)]"
                  onClose={() => setTimelineOpen(false)}
                />
              </div>
            </div>,
            document.body,
          )
        : null}
    </motion.div>
  );
}

const MemoServiceBox = React.memo(ServiceBox, serviceBoxPropsEqual);
export { MemoServiceBox };
export default MemoServiceBox;