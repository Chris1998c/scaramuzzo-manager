/**
 * Collaudo isolato: bozza Cassa cloud (nav immediata, refresh, 2 operatori, altro salone).
 * Uso: BASE_URL=http://127.0.0.1:3012 npx tsx scripts/collaudo-isolato-cassa-draft-cloud.ts
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createServerClient, type CookieOptions } from "@supabase/ssr";

const SALON_ID = 1;
const OTHER_SALON_ID = 2;
const PREFIX = "COLLAUDO_CASSA_DRAFT_CLOUD_";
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

async function main() {
  const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3012").replace(/\/$/, "");
  const admin = createClient(LOCAL_URL, LOCAL_SERVICE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  console.log(`\n=== Collaudo isolato bozza Cassa cloud ===\nBASE_URL=${baseUrl}\n`);

  const ping = await fetch(`${baseUrl}/login`);
  log("0.server", ping.ok ? "PASS" : "FAIL", `GET /login → ${ping.status}`);
  if (!ping.ok) process.exit(1);

  // Due sessioni reception stessa sede = due schede/browser autorizzati.
  const jarA = await signInMagic("reception.roma.isolato@example.com");
  log("1.auth.a", "PASS", "reception.roma tab A");
  const jarB = await signInMagic("reception.roma.isolato@example.com");
  log("1.auth.b", "PASS", "reception.roma tab B");

  await cleanup(admin);

  const piegaId = 9_201_001;
  const { data: cust } = await admin.from("customers").select("id").limit(1).maybeSingle();
  const customerId = String((cust as { id?: unknown } | null)?.id ?? "");
  if (!customerId) {
    log("2.customer", "FAIL", "nessun customer");
    process.exit(1);
  }

  const start = todayAt(15, 45);
  const created = await apiJson(baseUrl, jarA, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({
      salon_id: SALON_ID,
      customer_id: customerId,
      start_time: start,
      notes: `${PREFIX}cloud`,
      services: [{ service_id: piegaId, staff_id: 201 }],
    }),
  });
  const appointmentId = Number(created.json.appointment_id);
  if (!(created.status >= 200 && created.status < 300 && appointmentId > 0)) {
    log("3.create", "FAIL", `${created.status} ${JSON.stringify(created.json)}`);
    process.exit(1);
  }
  createdIds.push(appointmentId);
  log("3.create", "PASS", `id=${appointmentId}`);

  const payloadShampoo = {
    appointment_id: appointmentId,
    salon_id: SALON_ID,
    base_updated_at: null as string | null,
    payload: {
      v: 1,
      items: [
        {
          kind: "service",
          id: piegaId,
          name: "Piega",
          unitPrice: 19.5,
          listPrice: 25,
          qty: 1,
          staffId: 201,
        },
        {
          kind: "product",
          id: 777001,
          name: "Shampoo",
          unitPrice: 14,
          listPrice: 16,
          qty: 1,
          staffId: null,
        },
      ],
      paymentMethod: "card",
      globalDiscountEur: 3,
      globalDiscountPct: null,
    },
  };

  // Navigazione immediata: PUT subito dopo add (senza "blur")
  const put1 = await apiJson(baseUrl, jarA, "/api/cassa/drafts", {
    method: "PUT",
    body: JSON.stringify(payloadShampoo),
  });
  const draft1 = put1.json.draft as { updated_at?: string; payload?: { items?: unknown[] } } | undefined;
  log(
    "4.put.immediate",
    put1.status === 200 && Array.isArray(draft1?.payload?.items) && draft1!.payload!.items!.length === 2
      ? "PASS"
      : "FAIL",
    `${put1.status}`,
  );
  const baseAt = String(draft1?.updated_at ?? "");

  // Refresh / secondo browser stesso salone
  const getB = await apiJson(
    baseUrl,
    jarB,
    `/api/cassa/drafts?appointment_id=${appointmentId}&salon_id=${SALON_ID}`,
  );
  const draftB = getB.json.draft as {
    payload?: { items?: Array<{ id: number; kind: string; unitPrice: number }>; paymentMethod?: string; globalDiscountEur?: number };
    updated_at?: string;
  } | null;
  const refreshOk =
    getB.status === 200 &&
    draftB &&
    draftB.payload?.paymentMethod === "card" &&
    draftB.payload?.globalDiscountEur === 3 &&
    draftB.payload?.items?.some((i) => i.kind === "product" && i.id === 777001) &&
    draftB.payload?.items?.some((i) => i.kind === "service" && i.unitPrice === 19.5);
  log("5.refresh.second-browser", refreshOk ? "PASS" : "FAIL", `${getB.status}`);

  // Conflitto: B salva con base aggiornata, poi A con base vecchia
  const putB = await apiJson(baseUrl, jarB, "/api/cassa/drafts", {
    method: "PUT",
    body: JSON.stringify({
      appointment_id: appointmentId,
      salon_id: SALON_ID,
      base_updated_at: draftB?.updated_at ?? baseAt,
      payload: {
        ...payloadShampoo.payload,
        globalDiscountEur: 5,
        items: [
          ...(payloadShampoo.payload.items as unknown[]),
          {
            kind: "product",
            id: 777002,
            name: "Olio",
            unitPrice: 20,
            listPrice: 22,
            qty: 1,
            staffId: null,
          },
        ],
      },
    }),
  });
  log("6.put.b-newer", putB.status === 200 ? "PASS" : "FAIL", `${putB.status}`);

  const putAStale = await apiJson(baseUrl, jarA, "/api/cassa/drafts", {
    method: "PUT",
    body: JSON.stringify({
      ...payloadShampoo,
      base_updated_at: baseAt,
      payload: {
        ...payloadShampoo.payload,
        globalDiscountEur: 99,
      },
    }),
  });
  const conflictDraft = putAStale.json.draft as {
    payload?: { globalDiscountEur?: number };
  } | undefined;
  log(
    "7.conflict.stale-a",
    putAStale.status === 409 &&
      putAStale.json.conflict === true &&
      conflictDraft?.payload?.globalDiscountEur === 5
      ? "PASS"
      : "FAIL",
    `${putAStale.status} ${JSON.stringify(putAStale.json).slice(0, 180)}`,
  );

  // Altro salone rifiutato
  const putOther = await apiJson(baseUrl, jarA, "/api/cassa/drafts", {
    method: "PUT",
    body: JSON.stringify({
      ...payloadShampoo,
      salon_id: OTHER_SALON_ID,
      base_updated_at: null,
    }),
  });
  log(
    "8.other-salon.denied",
    putOther.status === 403 ? "PASS" : "FAIL",
    `${putOther.status}`,
  );

  const del = await apiJson(
    baseUrl,
    jarA,
    `/api/cassa/drafts?appointment_id=${appointmentId}&salon_id=${SALON_ID}`,
    { method: "DELETE" },
  );
  log("9.delete.after-sale", del.status === 200 ? "PASS" : "FAIL", `${del.status}`);

  const getGone = await apiJson(
    baseUrl,
    jarA,
    `/api/cassa/drafts?appointment_id=${appointmentId}&salon_id=${SALON_ID}`,
  );
  log(
    "10.get.after-delete",
    getGone.status === 200 && getGone.json.draft == null ? "PASS" : "FAIL",
    `${getGone.status}`,
  );

  // Dopo vendita collegata: PUT non deve ricreare la bozza
  const { data: anySale } = await admin
    .from("sales")
    .select("id")
    .eq("salon_id", SALON_ID)
    .limit(1)
    .maybeSingle();
  const saleId = Number((anySale as { id?: unknown } | null)?.id ?? 0);
  if (saleId > 0) {
    await admin.from("appointments").update({ sale_id: saleId }).eq("id", appointmentId);
    const putSold = await apiJson(baseUrl, jarA, "/api/cassa/drafts", {
      method: "PUT",
      body: JSON.stringify({ ...payloadShampoo, base_updated_at: null }),
    });
    log(
      "11.put.after-sold",
      putSold.status === 409 ? "PASS" : "FAIL",
      `${putSold.status} ${JSON.stringify(putSold.json).slice(0, 120)}`,
    );
    await admin.from("appointments").update({ sale_id: null }).eq("id", appointmentId);
  } else {
    log("11.put.after-sold", "FAIL", "nessuna sale di prova");
  }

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
