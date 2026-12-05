/**
 * Collaudo isolato: overlap Agenda (warning) + App Clienti (block) + Lista oggi.
 * Uso: BASE_URL=http://127.0.0.1:3012 node --experimental-strip-types scripts/collaudo-isolato-agenda-overlap.ts
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createServerClient, type CookieOptions } from "@supabase/ssr";
import {
  buildAgendaLanes,
  type AgendaLanePair,
} from "../lib/agenda/agendaGridLanes";
import { agendaLaneBoxGeometry } from "../lib/agenda/agendaBoxLayout";

const SALON_ID = 1;
const PREFIX = "COLLAUDO_AGENDA_OVERLAP_";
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

  console.log(`\n=== Collaudo isolato Agenda overlap + Lista ===\nBASE_URL=${baseUrl}\n`);

  try {
    const ping = await fetch(`${baseUrl}/login`);
    log("0.server", ping.ok ? "PASS" : "FAIL", `GET /login → ${ping.status}`);
    if (!ping.ok) process.exit(1);
  } catch (e) {
    log("0.server", "FAIL", String(e));
    process.exit(1);
  }

  try {
    await signInMagic("reception.roma.isolato@example.com", jar);
    log("1.auth", "PASS", "reception.roma.isolato magiclink");
  } catch (e) {
    log("1.auth", "FAIL", String(e));
    process.exit(1);
  }

  const me = await apiJson(baseUrl, jar, "/api/auth/me");
  log("1.session", me.status === 200 ? "PASS" : "FAIL", `HTTP ${me.status}`);
  if (me.status !== 200) process.exit(1);

  await cleanup(admin);

  const { data: cust } = await admin
    .from("customers")
    .select("id")
    .eq("salon_id", SALON_ID)
    .limit(1)
    .maybeSingle();
  let customerId = String((cust as { id?: unknown })?.id ?? "");
  if (!customerId) {
    const { data: anyCust } = await admin.from("customers").select("id").limit(1).maybeSingle();
    customerId = String((anyCust as { id?: unknown })?.id ?? "");
  }
  if (!customerId) {
    log("2.customer", "FAIL", "nessun customer");
    process.exit(1);
  }

  const staffId = 201;
  const serviceId = 9102;
  // Fasce serali: App Clienti rifiuta start_time nel passato.
  const slotA = todayAt(18, 0);
  const slotNear = todayAt(18, 15);
  const slotB = todayAt(18, 30);
  const slotC = todayAt(19, 0);

  const bodyBase = {
    salon_id: SALON_ID,
    customer_id: customerId,
    start_time: slotA,
    services: [{ service_id: serviceId, staff_id: staffId }],
  };

  const a1 = await apiJson(baseUrl, jar, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({ ...bodyBase, notes: `${PREFIX}a1` }),
  });
  const id1 = Number(a1.json.appointment_id);
  if (a1.status >= 200 && a1.status < 300 && id1 > 0) {
    createdIds.push(id1);
    log("2.create.a1", "PASS", `id=${id1} @ ${slotA}`);
  } else {
    log("2.create.a1", "FAIL", `${a1.status} ${JSON.stringify(a1.json)}`);
    process.exit(1);
  }

  const a2 = await apiJson(baseUrl, jar, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({
      ...bodyBase,
      start_time: slotNear,
      notes: `${PREFIX}a2-near`,
    }),
  });
  const id2 = Number(a2.json.appointment_id);
  const warn2 = String(a2.json.warning ?? "");
  if (
    a2.status >= 200 &&
    a2.status < 300 &&
    id2 > 0 &&
    warn2.includes("Collaboratore già impegnato")
  ) {
    createdIds.push(id2);
    log("3.overlap.two", "PASS", `id=${id2} warning`);
  } else {
    log("3.overlap.two", "FAIL", `${a2.status} ${JSON.stringify(a2.json)}`);
  }

  const a3 = await apiJson(baseUrl, jar, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({
      ...bodyBase,
      start_time: slotB,
      notes: `${PREFIX}a3-triple`,
    }),
  });
  const id3 = Number(a3.json.appointment_id);
  const warn3 = String(a3.json.warning ?? "");
  if (
    a3.status >= 200 &&
    a3.status < 300 &&
    id3 > 0 &&
    warn3.includes("Collaboratore già impegnato")
  ) {
    createdIds.push(id3);
    log("4.overlap.three", "PASS", `id=${id3} warning`);
  } else {
    log("4.overlap.three", "FAIL", `${a3.status} ${JSON.stringify(a3.json)}`);
  }

  // Sovrapposizione vera a tre (non catena 30′): tutti si intersecano a coppie.
  const starts = [slotA, slotNear, slotB];
  const laid = buildAgendaLanes(
    starts.map((start, i) => ({
      app: {
        appointment_services: [
          {
            id: i + 1,
            start_time: start,
            duration_minutes: 60,
            duration_active: null,
            duration_processing: null,
            need_processing: null,
            services: { id: serviceId, name: "S", duration: 60, color_code: "#a" },
          },
        ],
      },
      line: {
        start_time: start,
        duration_minutes: 60,
        duration_active: null,
        duration_processing: null,
        need_processing: null,
        services: { id: serviceId, name: "S", duration: 60, color_code: "#a" },
      },
    })) as AgendaLanePair[],
    26,
  );
  const laneOk =
    laid.length === 3 &&
    laid.every((x) => x.laneCount === 3) &&
    new Set(laid.map((x) => x.laneIndex)).size === 3;
  const boxes = [0, 1, 2].map((i) =>
    agendaLaneBoxGeometry({ columnWidth: 180, laneIndex: i, laneCount: 3 }),
  );
  const geomOk =
    boxes.every((b) => b.width >= 12) &&
    boxes[0]!.left + boxes[0]!.width <= boxes[1]!.left + 0.01 &&
    boxes[1]!.left + boxes[1]!.width <= boxes[2]!.left + 0.01;
  log(
    "5.lanes.three",
    laneOk && geomOk ? "PASS" : "FAIL",
    `laneCount=${laid.map((x) => x.laneCount).join(",")} widths=${boxes.map((b) => Math.round(b.width)).join(",")}`,
  );

  const free = await apiJson(baseUrl, jar, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({
      ...bodyBase,
      start_time: slotC,
      notes: `${PREFIX}drag-src`,
    }),
  });
  const idDrag = Number(free.json.appointment_id);
  if (free.status >= 200 && free.status < 300 && idDrag > 0) {
    createdIds.push(idDrag);
    log("6.drag.setup", "PASS", `id=${idDrag} @ ${slotC}`);
  } else {
    log("6.drag.setup", "FAIL", `${free.status} ${JSON.stringify(free.json)}`);
  }

  const { data: dragLines } = await admin
    .from("appointment_services")
    .select("id")
    .eq("appointment_id", idDrag);
  const lineId = Number((dragLines?.[0] as { id?: unknown })?.id);
  const drag = await apiJson(baseUrl, jar, `/api/agenda/lines/${lineId}`, {
    method: "PATCH",
    body: JSON.stringify({ start_time: slotA }),
  });
  const dragWarn = String(drag.json.warning ?? "");
  if (
    drag.status >= 200 &&
    drag.status < 300 &&
    dragWarn.includes("Collaboratore già impegnato")
  ) {
    log("6.drag.overlap", "PASS", dragWarn);
  } else {
    log("6.drag.overlap", "FAIL", `${drag.status} ${JSON.stringify(drag.json)}`);
  }

  const resize = await apiJson(baseUrl, jar, `/api/agenda/lines/${lineId}`, {
    method: "PATCH",
    body: JSON.stringify({ duration_minutes: 90 }),
  });
  if (resize.status >= 200 && resize.status < 300) {
    log("6.resize.overlap", "PASS", String(resize.json.warning ?? "ok"));
  } else {
    log("6.resize.overlap", "FAIL", `${resize.status} ${JSON.stringify(resize.json)}`);
  }

  const { data: persisted, error: persErr } = await admin
    .from("appointment_services")
    .select("id, appointment_id, start_time, duration_minutes, staff_id")
    .eq("staff_id", staffId)
    .in("appointment_id", createdIds);
  const persCount = persisted?.length ?? 0;
  log(
    "7.refresh.persist",
    !persErr && persCount >= 4 ? "PASS" : "FAIL",
    `rows=${persCount}${persErr ? ` ${persErr.message}` : ""}`,
  );

  // App Clienti: hard block sullo slot già occupato dalla reception
  const custJar: { name: string; value: string }[] = [];
  try {
    await signInMagic("cliente.alpha.isolato@example.com", custJar);
    const book = await apiJson(baseUrl, custJar, "/api/customer/v1/bookings", {
      method: "POST",
      headers: { "Idempotency-Key": `collaudo-overlap-${Date.now()}` },
      body: JSON.stringify({
        salon_id: SALON_ID,
        staff_id: staffId,
        start_time: slotA,
        service_ids: [9103],
        notes: `${PREFIX}customer_app`,
      }),
    });
    const errMsg = String(book.json.error ?? book.json.message ?? JSON.stringify(book.json));
    const blocked =
      book.status === 409 &&
      (errMsg.includes("impegnato") || errMsg.includes("conflict") || errMsg.includes("Conflict"));
    log(
      "8.customer_app.block",
      blocked ? "PASS" : "FAIL",
      `HTTP ${book.status} ${errMsg.slice(0, 160)}`,
    );
  } catch (e) {
    log("8.customer_app.block", "FAIL", String(e));
  }

  // Due prenotazioni online simultanee sullo stesso slot libero → una sola + 409
  const slotRace = todayAt(19, 30);
  await cleanup(admin);
  createdIds.length = 0;

  const raceBody = {
    salon_id: SALON_ID,
    staff_id: staffId,
    start_time: slotRace,
    service_ids: [9103],
    notes: `${PREFIX}race`,
  };
  const t0 = Date.now();
  const [raceA, raceB] = await Promise.all([
    apiJson(baseUrl, custJar, "/api/customer/v1/bookings", {
      method: "POST",
      headers: { "Idempotency-Key": `collaudo-race-a-${t0}` },
      body: JSON.stringify(raceBody),
    }),
    apiJson(baseUrl, custJar, "/api/customer/v1/bookings", {
      method: "POST",
      headers: { "Idempotency-Key": `collaudo-race-b-${t0}` },
      body: JSON.stringify(raceBody),
    }),
  ]);
  const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
  const winner =
    raceA.status === 201
      ? Number((raceA.json.booking as { id?: unknown } | undefined)?.id)
      : raceB.status === 201
        ? Number((raceB.json.booking as { id?: unknown } | undefined)?.id)
        : 0;
  if (winner > 0) createdIds.push(winner);

  const { count: raceCount } = await admin
    .from("appointments")
    .select("id", { count: "exact", head: true })
    .eq("salon_id", SALON_ID)
    .eq("source", "customer_app")
    .like("notes", `${PREFIX}race%`)
    .eq("status", "scheduled");

  const raceOk =
    raceStatuses[0] === 201 &&
    raceStatuses[1] === 409 &&
    Number(raceCount ?? 0) === 1;
  log(
    "8b.customer_app.race",
    raceOk ? "PASS" : "FAIL",
    `statuses=${raceA.status},${raceB.status} scheduled=${raceCount ?? "?"} winner=${winner || "-"}`,
  );

  const sales = await apiJson(baseUrl, jar, `/api/cassa/today-sales?salon_id=${SALON_ID}`);
  if (sales.status === 200 && Array.isArray(sales.json.sales)) {
    log("9.lista.oggi", "PASS", `HTTP 200 count=${(sales.json.sales as unknown[]).length}`);
  } else if (sales.status === 200) {
    log("9.lista.oggi", "PASS", `HTTP 200 keys=${Object.keys(sales.json).join(",")}`);
  } else {
    log("9.lista.oggi", "FAIL", `${sales.status} ${JSON.stringify(sales.json).slice(0, 200)}`);
  }

  await cleanup(admin);
  log("10.cleanup", "PASS", `removed ${PREFIX}*`);

  const fail = results.filter((r) => r.status === "FAIL").length;
  const pass = results.filter((r) => r.status === "PASS").length;
  console.log(`\n--- Riepilogo: PASS=${pass} FAIL=${fail} ---`);
  console.log(`COLLAUDO AGENDA OVERLAP+LISTA: ${fail === 0 ? "GO ✓" : "NO GO ✗"}\n`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
