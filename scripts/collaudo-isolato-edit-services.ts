/**
 * Collaudo isolato: edit servizi appuntamento (Piega → Colore+Piega → sola Piega).
 * Uso: BASE_URL=http://127.0.0.1:3012 node --experimental-strip-types scripts/collaudo-isolato-edit-services.ts
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createServerClient, type CookieOptions } from "@supabase/ssr";

const SALON_ID = 1;
const PREFIX = "COLLAUDO_EDIT_SERVICES_";
const LOCAL_URL = "http://127.0.0.1:54321";
const LOCAL_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const LOCAL_SERVICE =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";

type Step = { step: string; status: "PASS" | "FAIL"; detail?: string };
const results: Step[] = [];
const createdIds: number[] = [];
const createdServiceIds: number[] = [];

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

async function ensureService(
  admin: SupabaseClient,
  name: string,
  duration: number,
  price: number,
  preferredId: number,
): Promise<{ id: number; duration: number }> {
  const { data: existing } = await admin
    .from("services")
    .select("id, duration")
    .eq("name", name)
    .maybeSingle();
  let id = Number((existing as { id?: unknown } | null)?.id ?? 0);
  if (!id) {
    const { data: byId } = await admin
      .from("services")
      .select("id")
      .eq("id", preferredId)
      .maybeSingle();
    const insertId = byId ? preferredId + 17 : preferredId;
    const { data: created, error } = await admin
      .from("services")
      .insert({
        id: insertId,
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
      })
      .select("id, duration")
      .single();
    if (error || !created) throw new Error(error?.message ?? `create service ${name}`);
    id = Number((created as { id: unknown }).id);
    createdServiceIds.push(id);
  }
  const { error: priceErr } = await admin.from("service_prices").upsert(
    { salon_id: SALON_ID, service_id: id, price },
    { onConflict: "salon_id,service_id" },
  );
  if (priceErr) throw new Error(`price ${name}: ${priceErr.message}`);
  return { id, duration };
}

async function readAppointmentSnapshot(admin: SupabaseClient, appointmentId: number) {
  const { data: appt, error: aErr } = await admin
    .from("appointments")
    .select("id, start_time, end_time, staff_id, status")
    .eq("id", appointmentId)
    .single();
  if (aErr || !appt) throw new Error(aErr?.message ?? "appt missing");

  const { data: lines, error: lErr } = await admin
    .from("appointment_services")
    .select(
      "id, service_id, staff_id, start_time, duration_minutes, services:service_id(name)",
    )
    .eq("appointment_id", appointmentId)
    .order("start_time", { ascending: true });
  if (lErr) throw new Error(lErr.message);

  return {
    appt: appt as {
      id: number;
      start_time: string;
      end_time: string;
      staff_id: number | null;
      status: string;
    },
    lines: (lines ?? []) as Array<{
      id: number;
      service_id: number;
      staff_id: number | null;
      start_time: string;
      duration_minutes: number;
      services: { name?: string } | { name?: string }[] | null;
    }>,
  };
}

function serviceNames(
  lines: Array<{ services: { name?: string } | { name?: string }[] | null }>,
): string[] {
  return lines.map((l) => {
    const svc = Array.isArray(l.services) ? l.services[0] : l.services;
    return String(svc?.name ?? "");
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
  if (uniq.length) {
    await admin.from("appointment_services").delete().in("appointment_id", uniq);
    await admin.from("appointments").delete().in("id", uniq);
  }
  if (createdServiceIds.length) {
    await admin.from("service_prices").delete().in("service_id", createdServiceIds);
    await admin.from("services").delete().in("id", createdServiceIds);
  }
}

async function main() {
  const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3012").replace(/\/$/, "");
  const admin = createClient(LOCAL_URL, LOCAL_SERVICE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const jar: { name: string; value: string }[] = [];

  console.log(`\n=== Collaudo isolato edit servizi Piega cycle ===\nBASE_URL=${baseUrl}\n`);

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
    log("1.auth", "PASS", "reception.roma.isolato");
  } catch (e) {
    log("1.auth", "FAIL", String(e));
    process.exit(1);
  }

  await cleanup(admin);

  const piega = await ensureService(admin, "Piega Collaudo Edit", 30, 25, 9_201_001);
  const colore = await ensureService(admin, "Colore Collaudo Edit", 60, 55, 9_201_002);
  log("2.catalog", "PASS", `Piega=${piega.id} Colore=${colore.id}`);

  const { data: cust } = await admin
    .from("customers")
    .select("id")
    .eq("salon_id", SALON_ID)
    .limit(1)
    .maybeSingle();
  let customerId = String((cust as { id?: unknown } | null)?.id ?? "");
  if (!customerId) {
    const { data: anyCust } = await admin.from("customers").select("id").limit(1).maybeSingle();
    customerId = String((anyCust as { id?: unknown } | null)?.id ?? "");
  }
  if (!customerId) {
    log("2.customer", "FAIL", "nessun customer");
    process.exit(1);
  }
  log("2.customer", "PASS", customerId);

  const staffId = 201;
  const start = todayAt(17, 0);

  const created = await apiJson(baseUrl, jar, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({
      salon_id: SALON_ID,
      customer_id: customerId,
      start_time: start,
      notes: `${PREFIX}piega`,
      services: [{ service_id: piega.id, staff_id: staffId }],
    }),
  });
  const appointmentId = Number(created.json.appointment_id);
  if (!(created.status >= 200 && created.status < 300 && appointmentId > 0)) {
    log("3.create.piega", "FAIL", `${created.status} ${JSON.stringify(created.json)}`);
    process.exit(1);
  }
  createdIds.push(appointmentId);
  log("3.create.piega", "PASS", `id=${appointmentId}`);

  let snap = await readAppointmentSnapshot(admin, appointmentId);
  const names1 = serviceNames(snap.lines);
  const end1 = String(snap.appt.end_time);
  const piegaLineId = Number(snap.lines[0]?.id ?? 0);
  if (
    names1.length === 1 &&
    names1[0]?.includes("Piega") &&
    snap.lines[0]?.duration_minutes === 30 &&
    piegaLineId > 0
  ) {
    log("3.db.piega", "PASS", `end=${end1} lineId=${piegaLineId} services=${names1.join("+")}`);
  } else {
    log("3.db.piega", "FAIL", JSON.stringify({ names1, lines: snap.lines, end1 }));
  }

  // Empty services blocked
  const empty = await apiJson(baseUrl, jar, `/api/agenda/appointments/${appointmentId}`, {
    method: "PATCH",
    body: JSON.stringify({ services: [] }),
  });
  log(
    "4.empty.blocked",
    empty.status === 400 && String(empty.json.error ?? "").includes("almeno un servizio")
      ? "PASS"
      : "FAIL",
    `${empty.status} ${JSON.stringify(empty.json)}`,
  );

  // Piega → Colore + Piega
  const patchColor = await apiJson(baseUrl, jar, `/api/agenda/appointments/${appointmentId}`, {
    method: "PATCH",
    body: JSON.stringify({
      customer_id: customerId,
      notes: `${PREFIX}colore+piega`,
      services: [
        { service_id: colore.id, staff_id: staffId },
        { service_id: piega.id, staff_id: staffId },
      ],
    }),
  });
  const idAfterColor = Number(patchColor.json.appointment_id ?? appointmentId);
  if (
    patchColor.status >= 200 &&
    patchColor.status < 300 &&
    idAfterColor === appointmentId
  ) {
    log("5.patch.colore+piega", "PASS", `same id=${appointmentId}`);
  } else {
    log(
      "5.patch.colore+piega",
      "FAIL",
      `${patchColor.status} id=${idAfterColor} ${JSON.stringify(patchColor.json)}`,
    );
  }

  snap = await readAppointmentSnapshot(admin, appointmentId);
  const names2 = serviceNames(snap.lines);
  const end2 = String(snap.appt.end_time);
  const expectedEnd2Ms =
    new Date(start.replace(" ", "T")).getTime() + (colore.duration + piega.duration) * 60_000;
  // start may be without Z; parse via replace
  const end2Ms = new Date(end2.replace(" ", "T")).getTime();
  const endOk2 = Math.abs(end2Ms - expectedEnd2Ms) < 2000;
  const piegaAfterColor = snap.lines.find((l) => Number(l.service_id) === piega.id);
  const coloreLine = snap.lines.find((l) => Number(l.service_id) === colore.id);
  const piegaIdPreserved =
    piegaLineId > 0 && Number(piegaAfterColor?.id ?? 0) === piegaLineId;
  const coloreIsNew =
    Number(coloreLine?.id ?? 0) > 0 && Number(coloreLine?.id) !== piegaLineId;
  const orderOk =
    names2.length === 2 &&
    names2[0]?.includes("Colore") &&
    names2[1]?.includes("Piega") &&
    snap.appt.id === appointmentId;
  log(
    "5.refresh.agenda",
    orderOk && endOk2 ? "PASS" : "FAIL",
    `id=${snap.appt.id} end=${end2} services=${names2.join(" → ")}`,
  );
  log(
    "5.line-id.preserved",
    piegaIdPreserved && coloreIsNew ? "PASS" : "FAIL",
    `piegaId ${piegaLineId}→${piegaAfterColor?.id} coloreId=${coloreLine?.id}`,
  );
  log(
    "5.cassa.services",
    orderOk ? "PASS" : "FAIL",
    `appointment_services=${names2.join(",")}`,
  );

  // Colore+Piega → sola Piega
  const patchPiega = await apiJson(baseUrl, jar, `/api/agenda/appointments/${appointmentId}`, {
    method: "PATCH",
    body: JSON.stringify({
      customer_id: customerId,
      notes: `${PREFIX}sola-piega`,
      services: [{ service_id: piega.id, staff_id: staffId }],
    }),
  });
  const idAfterPiega = Number(patchPiega.json.appointment_id ?? 0);
  if (
    patchPiega.status >= 200 &&
    patchPiega.status < 300 &&
    idAfterPiega === appointmentId
  ) {
    log("6.patch.sola-piega", "PASS", `same id=${appointmentId}`);
  } else {
    log(
      "6.patch.sola-piega",
      "FAIL",
      `${patchPiega.status} id=${idAfterPiega} ${JSON.stringify(patchPiega.json)}`,
    );
  }

  snap = await readAppointmentSnapshot(admin, appointmentId);
  const names3 = serviceNames(snap.lines);
  const end3 = String(snap.appt.end_time);
  const expectedEnd3Ms =
    new Date(start.replace(" ", "T")).getTime() + piega.duration * 60_000;
  const end3Ms = new Date(end3.replace(" ", "T")).getTime();
  const endOk3 = Math.abs(end3Ms - expectedEnd3Ms) < 2000;
  const piegaFinalId = Number(snap.lines[0]?.id ?? 0);
  const aloneOk =
    names3.length === 1 &&
    names3[0]?.includes("Piega") &&
    snap.appt.id === appointmentId &&
    endOk3;
  log(
    "6.refresh.agenda",
    aloneOk ? "PASS" : "FAIL",
    `id=${snap.appt.id} end=${end3} services=${names3.join(" → ")}`,
  );
  log(
    "6.line-id.preserved",
    piegaFinalId === piegaLineId ? "PASS" : "FAIL",
    `piegaId ${piegaLineId}→${piegaFinalId}`,
  );
  log(
    "6.cassa.services",
    aloneOk ? "PASS" : "FAIL",
    `appointment_services=${names3.join(",")}`,
  );

  // Agenda list refresh: same appointment still present with updated end
  const { data: listRows, error: listErr } = await admin
    .from("appointments")
    .select("id, start_time, end_time, appointment_services(service_id, start_time, duration_minutes)")
    .eq("id", appointmentId)
    .maybeSingle();
  if (listErr || !listRows) {
    log("7.agenda.reload", "FAIL", listErr?.message ?? "missing");
  } else {
    const lines = (listRows as { appointment_services?: unknown[] }).appointment_services ?? [];
    log(
      "7.agenda.reload",
      Number((listRows as { id: unknown }).id) === appointmentId && lines.length === 1
        ? "PASS"
        : "FAIL",
      `id=${(listRows as { id: unknown }).id} lines=${lines.length} end=${(listRows as { end_time: unknown }).end_time}`,
    );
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
