import { redirect } from "next/navigation";

import { createServerSupabase } from "@/lib/supabaseServer";
import { requireDashboardAccess } from "@/lib/requireDashboardAccess";
import { fetchServicesForSettings } from "@/lib/servicesCatalog";
import { PageHeader } from "@/components/ui/PageHeader";
import ImpostazioniShell from "@/components/settings/ImpostazioniShell";

export const metadata = {
  title: "Impostazioni | Scaramuzzo Manager",
  description: "Listini, collaboratori, saloni e parametri operativi",
};

type ImpostazioniSearchParams = Record<string, string | string[] | undefined>;

export default async function ImpostazioniPage({
  searchParams,
}: {
  searchParams?: Promise<ImpostazioniSearchParams>;
}) {
  const supabase = await createServerSupabase();
  const access = await requireDashboardAccess();
  // Il ruolo "cliente" non accede alle impostazioni.
  if (access.role === "cliente") redirect("/dashboard");

  const sp = (await searchParams) ?? {};
  const rawSalon = sp.salon_id;
  const querySalon =
    typeof rawSalon === "string"
      ? Number(rawSalon)
      : Array.isArray(rawSalon)
        ? Number(rawSalon[0])
        : NaN;

  const baseSalonId = access.staffSalonId ?? access.defaultSalonId ?? null;
  let dataSalonId = baseSalonId;
  if (access.role === "coordinator" || access.role === "magazzino") {
    if (
      Number.isFinite(querySalon) &&
      querySalon > 0 &&
      access.allowedSalonIds.includes(querySalon)
    ) {
      dataSalonId = querySalon;
    }
  }

  const salonMeta =
    dataSalonId != null ? access.allowedSalons.find((s) => s.id === dataSalonId) : null;

  const canManageServices = access.role === "coordinator";
  const canManageProducts = access.role === "coordinator";
  const canManageStaff = access.role === "coordinator";
  const canManageOperationalCalendar = access.role === "coordinator";
  const canUseSessionPrinter = ["reception", "coordinator", "magazzino"].includes(
    access.role,
  );

  // Ingresso: solo Servizi (+ categorie per modal) e sede già risolto sopra.
  // Prodotti / collaboratori / saloni / fiscale / clienti si caricano all'apertura scheda.
  const [servicesSettled, categoriesSettled] = await Promise.all([
    fetchServicesForSettings(supabase, dataSalonId ?? 0)
      .then((data) => ({ ok: true as const, data }))
      .catch((e) => {
        console.error("Impostazioni: caricamento servizi", e);
        return { ok: false as const, data: [] as Awaited<ReturnType<typeof fetchServicesForSettings>> };
      }),
    Promise.resolve(
      supabase.from("service_categories").select("id, name").order("name"),
    )
      .then(({ data: catRows }) =>
        (catRows ?? []).map((c: { id: number; name: string }) => ({
          id: Number(c.id),
          name: String(c.name ?? ""),
        })),
      )
      .then((data) => ({ ok: true as const, data }))
      .catch((e: unknown) => {
        console.error("Impostazioni: categorie servizi", e);
        return { ok: false as const, data: [] as { id: number; name: string }[] };
      }),
  ]);

  const services = servicesSettled.data;
  const servicesUnavailable = !servicesSettled.ok;
  const categories = categoriesSettled.data;

  return (
    <div className="max-w-[1600px] mx-auto space-y-6 pb-12">
      <PageHeader meta="Listini, collaboratori, saloni e parametri operativi" />

      {servicesUnavailable ? (
        <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-200/90">
          Alcuni dati non sono disponibili in questo momento. Puoi continuare a usare le impostazioni
          già caricate; riprova più tardi per completare il caricamento.
        </div>
      ) : null}

      <ImpostazioniShell
        initialServices={services}
        initialSalonId={dataSalonId}
        initialSalonLabel={salonMeta?.name ?? null}
        categories={categories}
        canManageServices={canManageServices}
        canManageProducts={canManageProducts}
        canManageStaff={canManageStaff}
        canManageOperationalCalendar={canManageOperationalCalendar}
        canUseSessionPrinter={canUseSessionPrinter}
      />
    </div>
  );
}
