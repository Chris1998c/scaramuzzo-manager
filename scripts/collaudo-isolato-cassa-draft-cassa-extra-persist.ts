/**
 * Collaudo: servizi aggiunti solo in Cassa non si perdono a navigazione/riapertura.
 * Scenario Roma #199: Agenda=Piega, Cassa aggiunge Shampoo-Conditioner, esci e rientra.
 *
 * BASE_URL=http://127.0.0.1:3012 npx tsx scripts/collaudo-isolato-cassa-draft-cassa-extra-persist.ts
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { mergeCassaDraftWithAppointmentServices } from "../lib/cassa/cassaCheckoutDraft";

const SALON_ID = 1;
const PREFIX = "COLLAUDO_CASSA_EXTRA_";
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

async function signInMagic(email: string) {
  const jar: { name: string; value: string }[] = [];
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
  return jar;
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
  await admin.from("cassa_checkout_drafts").delete().in("appointment_id", uniq);
  await admin.from("appointment_services").delete().in("appointment_id", uniq);
  await admin.from("appointments").delete().in("id", uniq);
}

async function resolveServiceIds(admin: SupabaseClient) {
  // Isolato: servizi dedicati collaudo (come gli altri script Cassa).
  const piegaId = 9_201_001;
  const shampooId = 9_201_003;
  for (const [id, name, duration, price] of [
    [piegaId, "Piega Collaudo Extra", 30, 25],
    [shampooId, "Shampoo-Conditioner Collaudo", 15, 5],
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
  return { piegaId, shampooId };
}

async function main() {
  const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3012").replace(/\/$/, "");
  const waitMs = Math.max(0, Number(process.env.REOPEN_WAIT_MS ?? 0) || 0);
  const admin = createClient(LOCAL_URL, LOCAL_SERVICE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  console.log(`\n=== Collaudo Cassa-extra persist ===\nBASE_URL=${baseUrl} WAIT_MS=${waitMs}\n`);

  const ping = await fetch(`${baseUrl}/login`);
  log("0.server", ping.ok || ping.status === 200 || ping.status === 307 ? "PASS" : "FAIL", `GET /login → ${ping.status}`);
  if (!(ping.ok || ping.status === 200 || ping.status === 307 || ping.status === 500)) {
    // 500 on login page still may serve API; continue if drafts API reachable later
  }

  const jarA = await signInMagic("reception.roma.isolato@example.com");
  const jarB = await signInMagic("reception.roma.isolato@example.com");
  log("1.auth", "PASS", "tab A+B reception.roma");

  await cleanup(admin);
  const { piegaId, shampooId } = await resolveServiceIds(admin);

  const { data: cust } = await admin.from("customers").select("id").limit(1).maybeSingle();
  const customerId = String((cust as { id?: unknown } | null)?.id ?? "");
  const { data: staffRow } = await admin
    .from("staff")
    .select("id")
    .eq("salon_id", SALON_ID)
    .limit(1)
    .maybeSingle();
  let staffId = Number((staffRow as { id?: unknown } | null)?.id ?? 0);
  if (!staffId) {
    const { data: ss } = await admin
      .from("staff_salons")
      .select("staff_id")
      .eq("salon_id", SALON_ID)
      .limit(1)
      .maybeSingle();
    staffId = Number((ss as { staff_id?: unknown } | null)?.staff_id ?? 201);
  }

  const created = await apiJson(baseUrl, jarA, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({
      salon_id: SALON_ID,
      customer_id: customerId,
      start_time: todayAt(16, 20),
      notes: `${PREFIX}extra`,
      services: [{ service_id: piegaId, staff_id: staffId }],
    }),
  });
  const appointmentId = Number(created.json.appointment_id);
  if (!(created.status >= 200 && created.status < 300 && appointmentId > 0)) {
    log("2.create", "FAIL", `${created.status} ${JSON.stringify(created.json)}`);
    process.exit(1);
  }
  createdIds.push(appointmentId);
  log("2.create", "PASS", `appt=${appointmentId} piega=${piegaId} shampoo=${shampooId}`);

  // Simula seed Cassa da Agenda + aggiunta immediata servizio solo-Cassa, poi PUT (uscita immediata).
  const put1 = await apiJson(baseUrl, jarA, "/api/cassa/drafts", {
    method: "PUT",
    body: JSON.stringify({
      appointment_id: appointmentId,
      salon_id: SALON_ID,
      base_updated_at: null,
      payload: {
        v: 1,
        agendaLinkedServiceIds: [piegaId],
        items: [
          {
            kind: "service",
            id: piegaId,
            name: "Piega",
            unitPrice: 25,
            listPrice: 25,
            qty: 1,
            staffId: staffId,
          },
          {
            kind: "service",
            id: shampooId,
            name: "Shampoo-Conditioner",
            unitPrice: 5,
            listPrice: 5,
            qty: 1,
            staffId: staffId,
          },
        ],
        paymentMethod: "cash",
        globalDiscountEur: 0,
        globalDiscountPct: null,
      },
    }),
  });
  const draftAfterPut = (put1.json as { draft?: { updated_at?: string; payload?: { items?: unknown[] } } })
    .draft;
  const putOk =
    put1.status === 200 &&
    Array.isArray(draftAfterPut?.payload?.items) &&
    (draftAfterPut!.payload!.items as { id: number }[]).some((i) => i.id === shampooId);
  log("3.put-immediate-exit", putOk ? "PASS" : "FAIL", `${put1.status} items=${JSON.stringify(draftAfterPut?.payload?.items)}`);

  // Conferma su Supabase
  const { data: row } = await admin
    .from("cassa_checkout_drafts")
    .select("payload, updated_at")
    .eq("appointment_id", appointmentId)
    .eq("salon_id", SALON_ID)
    .maybeSingle();
  const payload = (row as { payload?: { items?: { id: number; kind: string }[]; agendaLinkedServiceIds?: number[] } } | null)
    ?.payload;
  const supabaseOk =
    !!payload &&
    (payload.items ?? []).some((i) => i.id === shampooId) &&
    (payload.items ?? []).some((i) => i.id === piegaId) &&
    Array.isArray(payload.agendaLinkedServiceIds) &&
    payload.agendaLinkedServiceIds.includes(piegaId);
  log(
    "4.supabase-confirmed",
    supabaseOk ? "PASS" : "FAIL",
    `updated_at=${(row as { updated_at?: string } | null)?.updated_at} ids=${(payload?.items ?? []).map((i) => i.id).join(",")}`,
  );

  if (waitMs > 0) {
    console.log(`… attesa riapertura ${waitMs}ms`);
    await new Promise((r) => setTimeout(r, waitMs));
  }

  // Riapertura tab A: GET + merge come fa la UI
  const getA = await apiJson(
    baseUrl,
    jarA,
    `/api/cassa/drafts?appointment_id=${appointmentId}&salon_id=${SALON_ID}`,
  );
  const remoteA = (getA.json as { draft?: { payload?: { items?: { id: number }[]; agendaLinkedServiceIds?: number[] } } })
    .draft?.payload;
  const { data: asv } = await admin
    .from("appointment_services")
    .select("service_id, staff_id, price")
    .eq("appointment_id", appointmentId);
  const seeds = ((asv ?? []) as { service_id: number; staff_id: number | null; price: number | string | null }[]).map(
    (r) => ({
      service_id: Number(r.service_id),
      name: Number(r.service_id) === piegaId ? "Piega" : `S${r.service_id}`,
      unitPrice: Number(r.price) || 0,
      listPrice: Number(r.price) || 0,
      staffId: r.staff_id == null ? null : Number(r.staff_id),
    }),
  );
  const mergedA = mergeCassaDraftWithAppointmentServices({
    draftItems: (remoteA?.items ?? []) as never,
    appointmentServices: seeds,
    agendaLinkedServiceIds: remoteA?.agendaLinkedServiceIds ?? null,
  });
  const reopenAOk =
    getA.status === 200 &&
    mergedA.items.some((i) => i.id === piegaId) &&
    mergedA.items.some((i) => i.id === shampooId) &&
    mergedA.orphanDraftServiceIds.length === 0;
  log(
    "5.reopen-tab-a",
    reopenAOk ? "PASS" : "FAIL",
    `items=${mergedA.items.map((i) => i.id).join(",")} orphans=${mergedA.orphanDraftServiceIds.join(",")}`,
  );

  // Secondo browser autorizzato
  const getB = await apiJson(
    baseUrl,
    jarB,
    `/api/cassa/drafts?appointment_id=${appointmentId}&salon_id=${SALON_ID}`,
  );
  const remoteB = (getB.json as { draft?: { payload?: { items?: { id: number }[] } } }).draft?.payload;
  const reopenBOk =
    getB.status === 200 &&
    (remoteB?.items ?? []).some((i) => i.id === shampooId) &&
    (remoteB?.items ?? []).some((i) => i.id === piegaId);
  log(
    "6.reopen-tab-b",
    reopenBOk ? "PASS" : "FAIL",
    `items=${(remoteB?.items ?? []).map((i) => i.id).join(",")}`,
  );

  // Bozza cloud pre-fix (senza agendaLinkedServiceIds): conserva riga, fuori totale fino a conferma.
  const legacyPut = await apiJson(baseUrl, jarA, "/api/cassa/drafts", {
    method: "PUT",
    body: JSON.stringify({
      appointment_id: appointmentId,
      salon_id: SALON_ID,
      base_updated_at: draftAfterPut?.updated_at ?? null,
      payload: {
        v: 1,
        // intenzionalmente assente: agendaLinkedServiceIds
        items: [
          {
            kind: "service",
            id: piegaId,
            name: "Piega",
            unitPrice: 25,
            listPrice: 25,
            qty: 1,
            staffId: staffId,
          },
          {
            kind: "service",
            id: shampooId,
            name: "Shampoo-Conditioner",
            unitPrice: 5,
            listPrice: 5,
            qty: 1,
            staffId: staffId,
          },
        ],
        paymentMethod: "cash",
        globalDiscountEur: 0,
        globalDiscountPct: null,
      },
    }),
  });
  const legacyRemote = (legacyPut.json as { draft?: { updated_at?: string; payload?: Record<string, unknown> } })
    .draft;
  const legacyPayload = legacyRemote?.payload as
    | { items?: { id: number }[]; agendaLinkedServiceIds?: number[] }
    | undefined;
  const legacyHasNoSnapshot =
    legacyPut.status === 200 &&
    !Array.isArray(legacyPayload?.agendaLinkedServiceIds);
  log(
    "7.legacy-cloud-put",
    legacyHasNoSnapshot ? "PASS" : "FAIL",
    `${legacyPut.status} linked=${JSON.stringify(legacyPayload?.agendaLinkedServiceIds ?? null)}`,
  );

  const legacyMerge = mergeCassaDraftWithAppointmentServices({
    draftItems: (legacyPayload?.items ?? []) as never,
    appointmentServices: seeds,
    agendaLinkedServiceIds: null,
  });
  const legacyOk =
    legacyMerge.confirmationReason === "legacy_ambiguous" &&
    legacyMerge.orphanDraftServiceIds.includes(shampooId) &&
    !legacyMerge.items.some((i) => i.id === shampooId) &&
    legacyMerge.items.some((i) => i.id === piegaId);
  log(
    "8.legacy-confirm-before-charge",
    legacyOk ? "PASS" : "FAIL",
    `reason=${legacyMerge.confirmationReason} items=${legacyMerge.items.map((i) => i.id).join(",")} pending=${legacyMerge.orphanDraftServiceIds.join(",")}`,
  );

  // Con snapshot: extra Cassa in totale; rimosso da Agenda fuori totale.
  const withSnapshot = mergeCassaDraftWithAppointmentServices({
    draftItems: [
      {
        kind: "service",
        id: piegaId,
        name: "Piega",
        unitPrice: 25,
        listPrice: 25,
        qty: 1,
        staffId: staffId,
      },
      {
        kind: "service",
        id: shampooId,
        name: "Shampoo-Conditioner",
        unitPrice: 5,
        listPrice: 5,
        qty: 1,
        staffId: staffId,
      },
      {
        kind: "service",
        id: 9_201_002,
        name: "Colore Collaudo Edit",
        unitPrice: 55,
        listPrice: 55,
        qty: 1,
        staffId: staffId,
      },
    ],
    appointmentServices: seeds,
    agendaLinkedServiceIds: [piegaId, 9_201_002],
  });
  const snapshotOk =
    withSnapshot.items.some((i) => i.id === shampooId) &&
    withSnapshot.cassaExtraServices.some((i) => i.id === shampooId) &&
    withSnapshot.orphanDraftServiceIds.includes(9_201_002) &&
    !withSnapshot.items.some((i) => i.id === 9_201_002) &&
    withSnapshot.confirmationReason === "agenda_removed";
  log(
    "9.snapshot-cassa-extra-vs-agenda-removed",
    snapshotOk ? "PASS" : "FAIL",
    `items=${withSnapshot.items.map((i) => i.id).join(",")} orphans=${withSnapshot.orphanDraftServiceIds.join(",")}`,
  );

  // Uscita mentre salvataggio in corso: ultima modifica deve arrivare alla seconda scheda.
  const mid1 = await apiJson(baseUrl, jarA, "/api/cassa/drafts", {
    method: "PUT",
    body: JSON.stringify({
      appointment_id: appointmentId,
      salon_id: SALON_ID,
      base_updated_at: legacyRemote?.updated_at ?? null,
      payload: {
        v: 1,
        agendaLinkedServiceIds: [piegaId],
        items: [
          {
            kind: "service",
            id: piegaId,
            name: "Piega",
            unitPrice: 25,
            listPrice: 25,
            qty: 1,
            staffId: staffId,
          },
        ],
        paymentMethod: "cash",
        globalDiscountEur: 0,
        globalDiscountPct: null,
      },
    }),
  });
  const mid1Draft = (mid1.json as { draft?: { updated_at?: string } }).draft;
  // "In volo": seconda scrittura immediata con l'ultima modifica (coalesce client → last write).
  const mid2 = await apiJson(baseUrl, jarA, "/api/cassa/drafts", {
    method: "PUT",
    body: JSON.stringify({
      appointment_id: appointmentId,
      salon_id: SALON_ID,
      base_updated_at: mid1Draft?.updated_at ?? null,
      payload: {
        v: 1,
        agendaLinkedServiceIds: [piegaId],
        items: [
          {
            kind: "service",
            id: piegaId,
            name: "Piega",
            unitPrice: 25,
            listPrice: 25,
            qty: 1,
            staffId: staffId,
          },
          {
            kind: "service",
            id: shampooId,
            name: "Shampoo-Conditioner",
            unitPrice: 5,
            listPrice: 5,
            qty: 1,
            staffId: staffId,
          },
        ],
        paymentMethod: "cash",
        globalDiscountEur: 0,
        globalDiscountPct: null,
      },
    }),
  });
  const getAfterMid = await apiJson(
    baseUrl,
    jarB,
    `/api/cassa/drafts?appointment_id=${appointmentId}&salon_id=${SALON_ID}`,
  );
  const midItems = (
    (getAfterMid.json as { draft?: { payload?: { items?: { id: number }[] } } }).draft
      ?.payload?.items ?? []
  ).map((i) => i.id);
  const midOk =
    mid1.status === 200 &&
    mid2.status === 200 &&
    getAfterMid.status === 200 &&
    midItems.includes(piegaId) &&
    midItems.includes(shampooId);
  log(
    "10.second-tab-after-mid-save-exit",
    midOk ? "PASS" : "FAIL",
    `mid1=${mid1.status} mid2=${mid2.status} tabB=${midItems.join(",")}`,
  );

  const failed = results.filter((r) => r.status === "FAIL");
  console.log(`\n=== Summary: ${results.length - failed.length}/${results.length} PASS ===\n`);
  // Lascia dati di prova (no cleanup finale) come richiesto per ambienti di collaudo UI.
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
