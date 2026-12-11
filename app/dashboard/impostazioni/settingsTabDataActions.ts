"use server";

import { createServerSupabase } from "@/lib/supabaseServer";
import { getUserAccess } from "@/lib/getUserAccess";
import { fetchProductsForSettings } from "@/lib/productsSettings";
import { fetchStaffForSettings } from "@/lib/staffSettingsServer";
import { fetchSalonsForSettings } from "@/lib/salonsSettings";
import { fetchCustomersDomainSnapshot } from "@/lib/customersDomainSnapshot";
import type { ProductSettingsRow } from "@/lib/productsSettings";
import type { StaffSettingsRow } from "@/lib/staffSettings";
import type { SalonSettingsRow } from "@/lib/salonsSettings";
import type { CustomersDomainSnapshot } from "@/lib/customersDomainTypes";

async function assertSettingsAccess() {
  const access = await getUserAccess();
  if (access.role === "cliente") {
    return { ok: false as const, error: "Accesso non consentito." };
  }
  return { ok: true as const, access };
}

export async function loadProductsSettingsTabAction(): Promise<
  { ok: true; data: ProductSettingsRow[] } | { ok: false; error: string }
> {
  const gate = await assertSettingsAccess();
  if (!gate.ok) return gate;
  try {
    const supabase = await createServerSupabase();
    const data = await fetchProductsForSettings(supabase);
    return { ok: true, data };
  } catch (e) {
    console.error("Impostazioni tab prodotti", e);
    return { ok: false, error: "Caricamento prodotti non disponibile." };
  }
}

export async function loadStaffSettingsTabAction(): Promise<
  { ok: true; data: StaffSettingsRow[] } | { ok: false; error: string }
> {
  const gate = await assertSettingsAccess();
  if (!gate.ok) return gate;
  try {
    const supabase = await createServerSupabase();
    const data = await fetchStaffForSettings(supabase);
    return { ok: true, data };
  } catch (e) {
    console.error("Impostazioni tab collaboratori", e);
    return { ok: false, error: "Caricamento collaboratori non disponibile." };
  }
}

export async function loadSalonsSettingsTabAction(): Promise<
  { ok: true; data: SalonSettingsRow[] } | { ok: false; error: string }
> {
  const gate = await assertSettingsAccess();
  if (!gate.ok) return gate;
  try {
    const supabase = await createServerSupabase();
    const data = await fetchSalonsForSettings(supabase);
    return { ok: true, data };
  } catch (e) {
    console.error("Impostazioni tab saloni", e);
    return { ok: false, error: "Caricamento saloni non disponibile." };
  }
}

export async function loadCustomersSettingsTabAction(): Promise<
  { ok: true; data: CustomersDomainSnapshot } | { ok: false; error: string }
> {
  const gate = await assertSettingsAccess();
  if (!gate.ok) return gate;
  try {
    const supabase = await createServerSupabase();
    const data = await fetchCustomersDomainSnapshot(supabase);
    return { ok: true, data };
  } catch (e) {
    console.error("Impostazioni tab clienti", e);
    return { ok: false, error: "Caricamento clienti non disponibile." };
  }
}
