import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Active staff IDs visible for a salon:
 * - All staff linked via public.staff_salons for this salon
 * - Plus legacy staff with public.staff.salon_id = salonId and no staff_salons rows at all
 *
 * If staff_salons is unavailable (migration/RLS), falls back to staff.salon_id only.
 *
 * Client UI (Agenda/Cassa): usare `fetchActiveStaffListForSalon` → `/api/staff`
 * (service role + authz sede). La RLS su `staff` filtra per sede primaria, quindi
 * un client JWT Reception non vede collaboratori multi-sede collegati solo via
 * staff_salons.
 */
export async function fetchActiveStaffIdsForSalon(
  supabase: SupabaseClient,
  salonId: number,
): Promise<number[]> {
  if (!Number.isFinite(salonId) || salonId <= 0) return [];

  const { data: junctionForSalon, error: jErr } = await supabase
    .from("staff_salons")
    .select("staff_id")
    .eq("salon_id", salonId);

  if (jErr) {
    console.warn("staff_salons unavailable, fallback staff.salon_id only:", jErr.message);
    const { data: legacyOnly, error: lErr } = await supabase
      .from("staff")
      .select("id")
      .eq("salon_id", salonId)
      .eq("active", true);
    if (lErr) throw lErr;
    return (legacyOnly ?? [])
      .map((r) => Number((r as { id: unknown }).id))
      .filter((id) => Number.isInteger(id) && id > 0);
  }

  const fromJunction = new Set<number>();
  for (const row of junctionForSalon ?? []) {
    const id = Number((row as { staff_id: unknown }).staff_id);
    if (Number.isInteger(id) && id > 0) fromJunction.add(id);
  }

  const { data: allLinks, error: allErr } = await supabase.from("staff_salons").select("staff_id");
  if (allErr) {
    console.warn("staff_salons staff_id list failed, using junction ∪ legacy salon column:", allErr.message);
    const { data: legacyRows, error: lErr } = await supabase
      .from("staff")
      .select("id")
      .eq("salon_id", salonId)
      .eq("active", true);
    if (lErr) throw lErr;
    const ids = new Set(fromJunction);
    for (const r of legacyRows ?? []) {
      const id = Number((r as { id: unknown }).id);
      if (Number.isInteger(id) && id > 0) ids.add(id);
    }
    return filterActiveStaffIds(supabase, Array.from(ids));
  }

  const staffWithAnyLink = new Set<number>();
  for (const row of allLinks ?? []) {
    const id = Number((row as { staff_id: unknown }).staff_id);
    if (Number.isInteger(id) && id > 0) staffWithAnyLink.add(id);
  }

  const { data: legacyCandidates, error: lErr } = await supabase
    .from("staff")
    .select("id")
    .eq("salon_id", salonId)
    .eq("active", true);

  if (lErr) throw lErr;

  const ids = new Set<number>(fromJunction);
  for (const r of legacyCandidates ?? []) {
    const id = Number((r as { id: unknown }).id);
    if (!Number.isInteger(id) || id <= 0) continue;
    if (!staffWithAnyLink.has(id)) ids.add(id);
  }

  return filterActiveStaffIds(supabase, Array.from(ids));
}

/** Junction staff_salons non filtra active: esclude collaboratori disattivati. */
async function filterActiveStaffIds(
  supabase: SupabaseClient,
  candidateIds: number[],
): Promise<number[]> {
  if (!candidateIds.length) return [];
  const { data, error } = await supabase
    .from("staff")
    .select("id")
    .in("id", candidateIds)
    .eq("active", true);
  if (error) throw error;
  return (data ?? [])
    .map((r) => Number((r as { id: unknown }).id))
    .filter((id) => Number.isInteger(id) && id > 0);
}

export async function fetchActiveStaffForSalon(
  supabase: SupabaseClient,
  salonId: number,
  selectColumns: string,
): Promise<Record<string, unknown>[]> {
  const ids = await fetchActiveStaffIdsForSalon(supabase, salonId);
  if (!ids.length) return [];

  const { data, error } = await supabase
    .from("staff")
    .select(selectColumns)
    .in("id", ids)
    .eq("active", true)
    .order("name", { ascending: true });

  if (error) throw error;
  return (data ?? []) as unknown as Record<string, unknown>[];
}

export type ActiveStaffListRow = { id: number; name: string };

/**
 * Lista operativa id+name per Agenda/Cassa (client).
 * Auth cookie → GET /api/staff (verifica sede, service role, campi minimi).
 */
export async function fetchActiveStaffListForSalon(
  salonId: number,
): Promise<ActiveStaffListRow[]> {
  if (!Number.isFinite(salonId) || salonId <= 0) return [];

  const res = await fetch(`/api/staff?salonId=${encodeURIComponent(String(salonId))}`, {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Staff list HTTP ${res.status}`);
  }
  const json = (await res.json()) as { staff?: ActiveStaffListRow[] };
  const rows = Array.isArray(json.staff) ? json.staff : [];
  return rows
    .map((r) => ({
      id: Number(r.id),
      name: String(r.name ?? "").trim(),
    }))
    .filter((r) => Number.isInteger(r.id) && r.id > 0)
    .map((r) => ({ id: r.id, name: r.name || `Staff #${r.id}` }));
}
