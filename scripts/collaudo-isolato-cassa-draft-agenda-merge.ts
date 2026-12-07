/**
 * Isolato: bozza Cassa + edit servizi Agenda (add Colore / remove Colore).
 * Uso: BASE_URL=http://127.0.0.1:3012 node --experimental-strip-types scripts/collaudo-isolato-cassa-draft-agenda-merge.ts
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createServerClient, type CookieOptions } from "@supabase/ssr";
import {
  mergeCassaDraftWithAppointmentServices,
  type CassaDraftLine,
} from "../lib/cassa/cassaCheckoutDraft";

const SALON_ID = 1;
const PREFIX = "COLLAUDO_CASSA_DRAFT_MERGE_";
const LOCAL_URL = "http://127.0.0.1:54321";
const LOCAL_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const LOCAL_SERVICE =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";

type Step = { step: string; status: "PASS" | "FAIL"; detail?: string };
const results: Step[] = [];
const createdIds: number[] = [];

function log(step: string, status: Step["status"], detail?: string) {
  results.push({ step, status, detail });
  console.log(`${status === "PASS" ? "✓" : "✗"} ${step}${detail ? ` — ${detail}` : ""}`);
}

function toNoZ(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function todayAt(hour: number, minute = 0): string {
  const now = new Date();
  return toNoZ(new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0));
}

function cookieHeader(store: { name: string; value: string }[]) {
  return store.map((c) => `${c.name}=${c.value}`).join("; ");
}

async function apiJson(
  baseUrl: string,
  jar: { name: string; value: string }[],
  path: string,
  init?: RequestInit,
) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader(jar),
      ...(init?.headers ?? {}),
    },
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

async function signInMagic(email: string, jar: { name: string; value: string }[]) {
  const authClient = createServerClient(LOCAL_URL, LOCAL_ANON, {
    cookies: {
      getAll() {
        return jar;
      },
      setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
        for (const c of cookiesToSet) {
          const idx = jar.findIndex((x) => x.name === c.name);
          if (idx >= 0) jar[idx] = { name: c.name, value: c.value };
          else jar.push({ name: c.name, value: c.value });
        }
      },
    },
  });
  const adminAuth = createClient(LOCAL_URL, LOCAL_SERVICE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const gen = await adminAuth.auth.admin.generateLink({ type: "magiclink", email });
  if (gen.error || !gen.data?.properties?.hashed_token) {
    throw new Error(gen.error?.message ?? "generateLink failed");
  }
  const verify = await authClient.auth.verifyOtp({
    type: "magiclink",
    token_hash: gen.data.properties.hashed_token,
  });
  if (verify.error || !verify.data.session) {
    throw new Error(verify.error?.message ?? "verifyOtp failed");
  }
}

function cartTotal(items: CassaDraftLine[], discountEur: number): number {
  const gross = items.reduce(
    (acc, it) => acc + Math.max(0, it.unitPrice) * Math.max(1, Math.trunc(it.qty)),
    0,
  );
  return Math.max(0, Math.round((gross - Math.max(0, discountEur)) * 100) / 100);
}

async function seedsFromAppointment(admin: SupabaseClient, appointmentId: number) {
  const { data: lines, error } = await admin
    .from("appointment_services")
    .select("service_id, staff_id, price, services:service_id(name)")
    .eq("appointment_id", appointmentId)
    .order("start_time", { ascending: true });
  if (error) throw new Error(error.message);
  return (lines ?? []).map((row) => {
    const r = row as {
      service_id: number;
      staff_id: number | null;
      price: number | null;
      services: { name?: string } | { name?: string }[] | null;
    };
    const svc = Array.isArray(r.services) ? r.services[0] : r.services;
    const price = Number(r.price ?? 0);
    return {
      service_id: Number(r.service_id),
      name: String(svc?.name ?? "Servizio"),
      unitPrice: price > 0 ? price : 0,
      listPrice: price > 0 ? price : 0,
      staffId: r.staff_id != null && Number(r.staff_id) > 0 ? Number(r.staff_id) : null,
    };
  });
}

async function cleanup(admin: SupabaseClient) {
  const { data: appts } = await admin
    .from("appointments")
    .select("id")
    .eq("salon_id", SALON_ID)
    .like("notes", `${PREFIX}%`);
  const ids = [
    ...createdIds,
    ...(appts ?? []).map((r) => Number((r as { id: unknown }).id)),
  ].filter((id) => Number.isFinite(id) && id > 0);
  const uniq = [...new Set(ids)];
  if (!uniq.length) return;
  await admin.from("appointment_services").delete().in("appointment_id", uniq);
  await admin.from("appointments").delete().in("id", uniq);
}

async function main() {
  const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3012").replace(/\/$/, "");
  const admin = createClient(LOCAL_URL, LOCAL_SERVICE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const jar: { name: string; value: string }[] = [];

  console.log(`\n=== Collaudo isolato bozza Cassa ↔ Agenda ===\nBASE_URL=${baseUrl}\n`);

  const ping = await fetch(`${baseUrl}/login`);
  log("0.server", ping.ok ? "PASS" : "FAIL", `GET /login → ${ping.status}`);
  if (!ping.ok) process.exit(1);

  await signInMagic("reception.roma.isolato@example.com", jar);
  log("1.auth", "PASS");

  await cleanup(admin);

  const piegaId = 9_201_001;
  const coloreId = 9_201_002;
  // reuse collaudo catalog if present
  for (const [id, name, duration, price] of [
    [piegaId, "Piega Collaudo Edit", 30, 25],
    [coloreId, "Colore Collaudo Edit", 60, 55],
  ] as const) {
    const { data: ex } = await admin.from("services").select("id").eq("id", id).maybeSingle();
    if (!ex) {
      await admin.from("services").insert({
        id,
        name,
        duration,
        duration_active: duration,
        duration_processing: 0,
        need_processing: false,
        active: true,
        visible_in_agenda: true,
        visible_in_cash: true,
        vat_rate: 22,
        color_code: "#a8754f",
        price,
      });
    }
    await admin.from("service_prices").upsert(
      { salon_id: SALON_ID, service_id: id, price },
      { onConflict: "salon_id,service_id" },
    );
  }

  const { data: cust } = await admin.from("customers").select("id").limit(1).maybeSingle();
  const customerId = String((cust as { id?: unknown } | null)?.id ?? "");
  if (!customerId) {
    log("2.customer", "FAIL", "nessun customer");
    process.exit(1);
  }

  const staffId = 201;
  const start = todayAt(16, 30);
  const created = await apiJson(baseUrl, jar, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({
      salon_id: SALON_ID,
      customer_id: customerId,
      start_time: start,
      notes: `${PREFIX}piega`,
      services: [{ service_id: piegaId, staff_id: staffId }],
    }),
  });
  const appointmentId = Number(created.json.appointment_id);
  if (!(created.status >= 200 && created.status < 300 && appointmentId > 0)) {
    log("3.create", "FAIL", `${created.status} ${JSON.stringify(created.json)}`);
    process.exit(1);
  }
  createdIds.push(appointmentId);
  log("3.create", "PASS", `id=${appointmentId}`);

  // Bozza reception già salvata: prezzo Piega editato, prodotto, sconto, staff
  const draftItems: CassaDraftLine[] = [
    {
      kind: "service",
      id: piegaId,
      name: "Piega Collaudo Edit",
      unitPrice: 19.5,
      listPrice: 25,
      qty: 1,
      staffId: 202,
    },
    {
      kind: "product",
      id: 777001,
      name: "Shampoo bozza",
      unitPrice: 14,
      listPrice: 16,
      qty: 2,
      staffId: null,
    },
  ];
  const draftDiscount = 3;
  const draftBefore = cartTotal(draftItems, draftDiscount);

  // Agenda: aggiungi Colore + Piega
  const patchAdd = await apiJson(baseUrl, jar, `/api/agenda/appointments/${appointmentId}`, {
    method: "PATCH",
    body: JSON.stringify({
      customer_id: customerId,
      notes: `${PREFIX}colore+piega`,
      services: [
        { service_id: coloreId, staff_id: staffId },
        { service_id: piegaId, staff_id: staffId },
      ],
    }),
  });
  log(
    "4.agenda.add-colore",
    patchAdd.status >= 200 && patchAdd.status < 300 ? "PASS" : "FAIL",
    `${patchAdd.status}`,
  );

  const seedsAdd = await seedsFromAppointment(admin, appointmentId);
  const mergeAdd = mergeCassaDraftWithAppointmentServices({
    draftItems,
    appointmentServices: seedsAdd,
  });
  const piegaKept = mergeAdd.items.find((i) => i.kind === "service" && i.id === piegaId);
  const coloreAdded = mergeAdd.items.find((i) => i.kind === "service" && i.id === coloreId);
  const productKept = mergeAdd.items.find((i) => i.kind === "product" && i.id === 777001);
  const addOk =
    !!piegaKept &&
    piegaKept.unitPrice === 19.5 &&
    piegaKept.staffId === 202 &&
    !!coloreAdded &&
    !!productKept &&
    productKept.qty === 2 &&
    mergeAdd.addedServiceIds.includes(coloreId) &&
    mergeAdd.orphanDraftServiceIds.length === 0;
  log(
    "5.cassa.after-add",
    addOk ? "PASS" : "FAIL",
    `items=${mergeAdd.items.map((i) => `${i.kind}:${i.id}@${i.unitPrice}`).join(",")} discountKept=${draftDiscount} total=${cartTotal(mergeAdd.items, draftDiscount)} (was ${draftBefore})`,
  );

  // Agenda: togli Colore → sola Piega
  const patchRm = await apiJson(baseUrl, jar, `/api/agenda/appointments/${appointmentId}`, {
    method: "PATCH",
    body: JSON.stringify({
      customer_id: customerId,
      notes: `${PREFIX}sola-piega`,
      services: [{ service_id: piegaId, staff_id: staffId }],
    }),
  });
  log(
    "6.agenda.remove-colore",
    patchRm.status >= 200 && patchRm.status < 300 ? "PASS" : "FAIL",
    `${patchRm.status}`,
  );

  // Bozza come sarebbe dopo l'add (Colore già in bozza con prezzo editato)
  const draftWithColore: CassaDraftLine[] = [
    ...mergeAdd.items.map((i) =>
      i.id === coloreId
        ? { ...i, unitPrice: 48, listPrice: 55, staffId: 202 }
        : { ...i },
    ),
  ];
  const seedsRm = await seedsFromAppointment(admin, appointmentId);
  const mergeRm = mergeCassaDraftWithAppointmentServices({
    draftItems: draftWithColore,
    appointmentServices: seedsRm,
    // Snapshot Agenda dopo l'add: Colore era linkato → orfano se tolto.
    agendaLinkedServiceIds: mergeAdd.nextAgendaLinkedServiceIds,
  });
  const coloreInCart = mergeRm.items.some((i) => i.kind === "service" && i.id === coloreId);
  const orphanHasColore = mergeRm.orphanDraftServices.some((i) => i.id === coloreId);
  const totalWithoutOrphan = cartTotal(mergeRm.items, draftDiscount);
  const totalIfOrphanForced = cartTotal(
    [...mergeRm.items, ...mergeRm.orphanDraftServices],
    draftDiscount,
  );
  const removeOk =
    !coloreInCart &&
    orphanHasColore &&
    mergeRm.items.some((i) => i.id === piegaId && i.unitPrice === 19.5 && i.staffId === 202) &&
    mergeRm.items.some((i) => i.kind === "product" && i.id === 777001) &&
    totalWithoutOrphan < totalIfOrphanForced;
  log(
    "7.cassa.after-remove",
    removeOk ? "PASS" : "FAIL",
    `cartHasColore=${coloreInCart} orphan=${mergeRm.orphanDraftServiceNames.join(",")} total=${totalWithoutOrphan} vs withOrphan=${totalIfOrphanForced}`,
  );

  // Scelta esplicita: ripristino orfano → entra nel totale
  const restored = [...mergeRm.items, ...mergeRm.orphanDraftServices];
  const restoreOk =
    restored.some((i) => i.id === coloreId && i.unitPrice === 48) &&
    cartTotal(restored, draftDiscount) === totalIfOrphanForced;
  log(
    "8.explicit-restore",
    restoreOk ? "PASS" : "FAIL",
    `total=${cartTotal(restored, draftDiscount)}`,
  );

  await cleanup(admin);

  const failed = results.filter((r) => r.status === "FAIL");
  console.log(
    `\n=== Summary: ${results.length - failed.length}/${results.length} PASS ===\n`,
  );
  if (failed.length) {
    for (const f of failed) console.log(`FAIL ${f.step}: ${f.detail ?? ""}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
