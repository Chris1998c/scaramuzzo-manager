import { SLOT_MINUTES } from "@/components/agenda/utils";

export type AgendaServiceCatalogRow = {
  id: number;
  name?: string | null;
  duration?: number | null;
};

export type ServiceTimelineItem = {
  id: number;
  name: string | undefined;
  duration: number;
  startTime: string;
};

/** Allinea orario slot griglia alla lista slot disponibili (step 15m). */
export function resolveGridStartTime(slotTime: string, agendaHours: string[]): string {
  const t = String(slotTime ?? "").trim();
  if (!agendaHours.length) return t;
  return agendaHours.includes(t) ? t : agendaHours[0] ?? t;
}

/** Timeline servizi sequenziale da start_time + durate catalogo (source of truth UI create). */
export function buildSequentialServiceTimeline(args: {
  currentDate: string;
  startTime: string;
  serviceIds: number[];
  services: AgendaServiceCatalogRow[];
  slotMinutes?: number;
}): ServiceTimelineItem[] {
  const step = args.slotMinutes ?? SLOT_MINUTES;
  const start = String(args.startTime ?? "").trim();
  if (!start || !args.serviceIds.length) return [];

  let cursor = new Date(`${args.currentDate}T${start}:00`);

  return args.serviceIds.map((sid) => {
    const s = args.services.find((x) => x.id === sid);
    const duration = Math.max(step, Number(s?.duration ?? step));

    const item: ServiceTimelineItem = {
      id: sid,
      name: s?.name ?? undefined,
      duration,
      startTime: cursor.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      }),
    };

    cursor = new Date(cursor.getTime() + duration * 60_000);
    return item;
  });
}

export function totalTimelineMinutes(items: ServiceTimelineItem[]): number {
  return items.reduce((acc, s) => acc + s.duration, 0);
}

/** Fine prevista (HH:MM) da start + somma durate timeline. */
export function timelineEndTimeLabel(
  currentDate: string,
  startTime: string,
  totalMinutes: number,
): string {
  const start = String(startTime ?? "").trim();
  if (!start || !Number.isFinite(totalMinutes) || totalMinutes <= 0) return "—";
  const end = new Date(`${currentDate}T${start}:00`);
  if (Number.isNaN(end.getTime())) return "—";
  end.setMinutes(end.getMinutes() + totalMinutes);
  return end.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function filterServicesByQuery<T extends { name?: string | null }>(
  services: T[],
  rawQuery: string,
): T[] {
  const q = String(rawQuery ?? "").toLowerCase().trim();
  if (!q) return services;
  return services.filter((s) =>
    String(s.name ?? "")
      .toLowerCase()
      .includes(q),
  );
}

export function toStrOrNull(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  return String(v);
}

export function numOr(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Composizione servizi (ordine + staff) come in EditAppointmentModal seed. */
export function buildServiceCompositionKey(
  lines: Array<{ service_id?: unknown; staff_id?: unknown; start_time?: unknown }>,
): string {
  const sorted = [...lines].sort((a, b) =>
    String(a.start_time ?? "").localeCompare(String(b.start_time ?? "")),
  );
  const ids: number[] = [];
  const parts: string[] = [];
  for (const l of sorted) {
    const sid = Number(l.service_id);
    if (!Number.isFinite(sid) || sid <= 0) continue;
    if (ids.includes(sid)) continue;
    ids.push(sid);
    const staff = l.staff_id == null || l.staff_id === "" ? "null" : String(l.staff_id);
    parts.push(`${sid}:${staff}`);
  }
  return parts.join("|");
}

export function buildSelectedServiceCompositionKey(
  serviceIds: number[],
  assignments: Record<number, string | null | undefined>,
): string {
  return serviceIds
    .map((sid) => {
      const raw = assignments[sid];
      const staff = raw == null || raw === "" ? "null" : String(raw);
      return `${sid}:${staff}`;
    })
    .join("|");
}

/** true se la composizione UI coincide con le righe server (stesso ordine/staff). */
export function isServiceCompositionUnchanged(
  lines: Array<{ service_id?: unknown; staff_id?: unknown; start_time?: unknown }>,
  serviceIds: number[],
  assignments: Record<number, string | null | undefined>,
): boolean {
  return (
    buildServiceCompositionKey(lines) ===
    buildSelectedServiceCompositionKey(serviceIds, assignments)
  );
}
