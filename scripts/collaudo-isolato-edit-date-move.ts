/**
 * Collaudo: sposta appuntamento (2 servizi) a domani via PATCH esistente.
 * Uso: BASE_URL=http://127.0.0.1:3000 node --experimental-strip-types scripts/collaudo-isolato-edit-date-move.ts
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createServerClient, type CookieOptions } from "@supabase/ssr";

const AGENDA_CUSTOMER_SELECT = `
  id,
  start_time,
  customer:customer_id ( first_name, last_name, phone )
`;

function formatTooltip(c: {
  first_name?: string | null;
  last_name?: string | null;
  phone?: string | null;
}): string {
  const name = `${c.first_name ?? ""} ${c.last_name ?? ""}`.trim() || "Cliente";
  const phone = String(c.phone ?? "").trim();
  return phone ? `${name} · ${phone}` : name;
}

const SALON_ID = 1;
const PREFIX = "COLLAUDO_EDIT_DATE_";
const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || "";
const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || "";
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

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

function isoDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function todayAt(hour: number, minute = 0): { ts: string; day: string } {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  return { ts: toNoZ(d), day: isoDay(d) };
}

function tomorrowDay(): string {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return isoDay(d);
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
  const authClient = createServerClient(url, anon, {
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
  const adminAuth = createClient(url, serviceKey, {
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
  if (uniq.length) {
    await admin.from("appointment_services").delete().in("appointment_id", uniq);
    await admin.from("appointments").delete().in("id", uniq);
  }
}

async function main() {
  const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
  if (!url || !anon || !serviceKey) {
    console.error("Missing SUPABASE env (NEXT_PUBLIC_SUPABASE_URL / ANON / SERVICE_ROLE)");
    process.exit(1);
  }
  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const jar: { name: string; value: string }[] = [];

  console.log(`\n=== Collaudo spostamento data (2 servizi) ===\nBASE_URL=${baseUrl}\n`);

  try {
    const ping = await fetch(`${baseUrl}/login`);
    log("0.server", ping.ok ? "PASS" : "FAIL", `GET /login → ${ping.status}`);
    if (!ping.ok) process.exit(1);
  } catch (e) {
    log("0.server", "FAIL", String(e));
    process.exit(1);
  }

  const email = (process.env.SMOKE_RECEPTION_EMAIL ?? "romascaramuzzo@gmail.com").trim();
  const password = process.env.SMOKE_RECEPTION_PASSWORD?.trim();
  try {
    if (password) {
      const authClient = createServerClient(url, anon, {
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
      const { data, error } = await authClient.auth.signInWithPassword({ email, password });
      if (error || !data.session) throw new Error(error?.message ?? "signInWithPassword failed");
      log("1.auth", "PASS", `password (${email})`);
    } else {
      await signInMagic(email, jar);
      log("1.auth", "PASS", `magiclink (${email})`);
    }
  } catch (e) {
    log("1.auth", "FAIL", String(e));
    process.exit(1);
  }

  await cleanup(admin);

  const { data: services, error: svcErr } = await admin
    .from("services")
    .select("id, name, duration, duration_processing, need_processing")
    .eq("visible_in_agenda", true)
    .eq("active", true)
    .limit(20);
  if (svcErr || !services?.length) {
    log("2.services", "FAIL", svcErr?.message ?? "nessun servizio");
    process.exit(1);
  }
  const withPosa = services.find(
    (s) => Number((s as { duration_processing?: unknown }).duration_processing ?? 0) > 0,
  );
  const plain = services.find((s) => Number((s as { id: unknown }).id) !== Number((withPosa as { id?: unknown } | undefined)?.id));
  const svcA = withPosa ?? services[0]!;
  const svcB = plain && Number((plain as { id: unknown }).id) !== Number((svcA as { id: unknown }).id)
    ? plain
    : services.find((s) => Number((s as { id: unknown }).id) !== Number((svcA as { id: unknown }).id)) ?? svcA;
  log(
    "2.services",
    "PASS",
    `${(svcA as { name: string }).name}+${(svcB as { name: string }).name}`,
  );

  let customerId = "";
  let customerPhone = "";
  const { data: cust } = await admin
    .from("customers")
    .select("id, first_name, last_name, phone")
    .not("phone", "is", null)
    .neq("phone", "")
    .limit(1)
    .maybeSingle();
  if (cust) {
    customerId = String((cust as { id: unknown }).id);
    customerPhone = String((cust as { phone?: unknown }).phone ?? "");
  } else {
    const { data: anyCust } = await admin.from("customers").select("id, phone").limit(1).maybeSingle();
    customerId = String((anyCust as { id?: unknown } | null)?.id ?? "");
    customerPhone = String((anyCust as { phone?: unknown } | null)?.phone ?? "");
  }
  if (!customerId) {
    log("2.customer", "FAIL", "nessun customer");
    process.exit(1);
  }
  log("2.customer", "PASS", `${customerId} phone=${customerPhone ? "yes" : "no"}`);

  const { data: staffRow } = await admin
    .from("staff")
    .select("id")
    .eq("salon_id", SALON_ID)
    .eq("active", true)
    .limit(1)
    .maybeSingle();
  const staffId = Number((staffRow as { id?: unknown } | null)?.id ?? 0);
  if (!staffId) {
    log("2.staff", "FAIL", "nessun staff");
    process.exit(1);
  }
  log("2.staff", "PASS", String(staffId));

  // Fascia mattina: meno conflitti quando divergiamo le durate
  const { ts: start, day: originDay } = todayAt(10, 0);
  const destDay = tomorrowDay();

  const created = await apiJson(baseUrl, jar, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({
      salon_id: SALON_ID,
      customer_id: customerId,
      start_time: start,
      notes: `${PREFIX}two-services`,
      services: [
        { service_id: Number((svcA as { id: unknown }).id), staff_id: staffId },
        { service_id: Number((svcB as { id: unknown }).id), staff_id: staffId },
      ],
    }),
  });
  const appointmentId = Number(created.json.appointment_id);
  if (!(created.status >= 200 && created.status < 300 && appointmentId > 0)) {
    log("3.create", "FAIL", `${created.status} ${JSON.stringify(created.json)}`);
    process.exit(1);
  }
  createdIds.push(appointmentId);
  log("3.create", "PASS", `id=${appointmentId} day=${originDay}`);

  const { data: linesFresh } = await admin
    .from("appointment_services")
    .select(
      "id, service_id, staff_id, price, vat_rate, duration_minutes, duration_active, duration_processing, need_processing, start_time",
    )
    .eq("appointment_id", appointmentId)
    .order("start_time", { ascending: true });
  const beforeCount = linesFresh?.length ?? 0;
  if (beforeCount !== 2) {
    log("3.lines", "FAIL", `n=${beforeCount}`);
    process.exit(1);
  }

  // Snapshot diversi dal catalogo (prezzi / durate / posa), totali corti per evitare overlap staff
  type Snap = {
    price: number;
    vat_rate: number;
    duration_minutes: number;
    duration_active: number;
    duration_processing: number;
    need_processing: boolean;
  };
  const customSnapshots: Snap[] = [
    {
      price: 77.7,
      vat_rate: 10,
      duration_minutes: 20,
      duration_active: 10,
      duration_processing: 10,
      need_processing: true,
    },
    {
      price: 12.5,
      vat_rate: 22,
      duration_minutes: 25,
      duration_active: 25,
      duration_processing: 0,
      need_processing: false,
    },
  ];
  for (let i = 0; i < 2; i++) {
    const line = linesFresh![i] as { id: number; service_id: number };
    const catalog = [svcA, svcB].find(
      (s) => Number((s as { id: unknown }).id) === Number(line.service_id),
    ) as {
      duration?: unknown;
      duration_processing?: unknown;
    };
    const catalogDur = Number(catalog?.duration ?? 0);
    const catalogPosa = Number(catalog?.duration_processing ?? 0);
    const snap = { ...customSnapshots[i]! };
    if (snap.duration_minutes === catalogDur) {
      snap.duration_minutes = catalogDur === 20 ? 35 : 20;
    }
    if (snap.duration_processing === catalogPosa && snap.need_processing) {
      snap.duration_processing = catalogPosa === 10 ? 15 : 10;
      snap.duration_active = Math.max(5, snap.duration_minutes - snap.duration_processing);
      if (snap.duration_active + snap.duration_processing !== snap.duration_minutes) {
        snap.duration_minutes = snap.duration_active + snap.duration_processing;
      }
    }
    customSnapshots[i] = snap;
    const { error: upErr } = await admin
      .from("appointment_services")
      .update(snap)
      .eq("id", line.id);
    if (upErr) {
      log("3.diverge", "FAIL", upErr.message);
      process.exit(1);
    }
  }

  // Riallinea start righe + header dopo durate custom (fascia libera)
  const slotHour = 10;
  const { data: linesBeforeRebuild } = await admin
    .from("appointment_services")
    .select(
      "id, service_id, staff_id, price, vat_rate, duration_minutes, duration_active, duration_processing, need_processing, start_time",
    )
    .eq("appointment_id", appointmentId)
    .order("start_time", { ascending: true });
  let cursor = new Date(
    new Date().getFullYear(),
    new Date().getMonth(),
    new Date().getDate(),
    slotHour,
    0,
    0,
    0,
  );
  const originStartTs = toNoZ(cursor);
  for (const l of linesBeforeRebuild ?? []) {
    const dur = Number((l as { duration_minutes: unknown }).duration_minutes);
    await admin
      .from("appointment_services")
      .update({ start_time: toNoZ(cursor) })
      .eq("id", Number((l as { id: unknown }).id));
    cursor = new Date(cursor.getTime() + dur * 60_000);
  }
  const { error: hdrErr } = await admin
    .from("appointments")
    .update({ start_time: originStartTs, end_time: toNoZ(cursor) })
    .eq("id", appointmentId);
  if (hdrErr) {
    log("3.realign", "FAIL", hdrErr.message);
    process.exit(1);
  }

  const { data: linesPinned } = await admin
    .from("appointment_services")
    .select(
      "id, service_id, staff_id, price, vat_rate, duration_minutes, duration_active, duration_processing, need_processing, start_time",
    )
    .eq("appointment_id", appointmentId)
    .order("start_time", { ascending: true });

  const fingerprint = (rows: typeof linesPinned) =>
    (rows ?? []).map((l) => ({
      id: Number((l as { id: unknown }).id),
      service_id: Number((l as { service_id: unknown }).service_id),
      staff_id: Number((l as { staff_id: unknown }).staff_id),
      price: Number((l as { price: unknown }).price),
      vat_rate: Number((l as { vat_rate: unknown }).vat_rate),
      duration_minutes: Number((l as { duration_minutes: unknown }).duration_minutes),
      duration_active: Number((l as { duration_active: unknown }).duration_active),
      duration_processing: Number((l as { duration_processing: unknown }).duration_processing),
      need_processing: Boolean((l as { need_processing: unknown }).need_processing),
    }));

  const beforeFp = fingerprint(linesPinned);
  const diverged = beforeFp.every((row, i) => {
    const catalog = [svcA, svcB].find(
      (s) => Number((s as { id: unknown }).id) === row.service_id,
    ) as { duration?: unknown; duration_processing?: unknown } | undefined;
    const catDur = Number(catalog?.duration ?? NaN);
    const catPosa = Number(catalog?.duration_processing ?? NaN);
    return (
      row.price === customSnapshots[i]!.price &&
      (row.duration_minutes !== catDur || row.duration_processing !== catPosa)
    );
  });
  log(
    "3.diverge",
    diverged && beforeFp.length === 2 ? "PASS" : "FAIL",
    JSON.stringify(beforeFp),
  );

  // Tooltip shape from list select (no per-card fetch)
  const { data: listRow, error: listErr } = await admin
    .from("appointments")
    .select(AGENDA_CUSTOMER_SELECT)
    .eq("id", appointmentId)
    .maybeSingle();
  if (listErr || !listRow) {
    log("4.tooltip.select", "FAIL", listErr?.message ?? "missing");
  } else {
    const raw = (listRow as { customer?: unknown }).customer;
    const c = (Array.isArray(raw) ? raw[0] : raw) as {
      first_name?: string;
      last_name?: string;
      phone?: string | null;
    } | null;
    const tip = formatTooltip(c ?? {});
    const phone = String(c?.phone ?? "").trim();
    const ok =
      tip.includes(String(c?.first_name ?? "").trim() || "Cliente") &&
      (phone ? tip.includes(phone) : !tip.includes("·"));
    log("4.tooltip.select", ok ? "PASS" : "FAIL", tip);
  }

  const newStart = `${destDay}T10:00:00`;
  // Solo data: niente services — deve spostare le righe esistenti
  const patchBody = {
    customer_id: customerId,
    notes: `${PREFIX}moved-tomorrow`,
    start_time: newStart,
  };
  if ("services" in patchBody) {
    log("5.patch.no_services", "FAIL", "services presenti nel body");
  } else {
    log("5.patch.no_services", "PASS");
  }
  const patch = await apiJson(baseUrl, jar, `/api/agenda/appointments/${appointmentId}`, {
    method: "PATCH",
    body: JSON.stringify(patchBody),
  });
  if (!(patch.status >= 200 && patch.status < 300)) {
    log("5.patch.move", "FAIL", `${patch.status} ${JSON.stringify(patch.json)}`);
  } else {
    log("5.patch.move", "PASS", `→ ${destDay}`);
  }

  const { data: apptAfter } = await admin
    .from("appointments")
    .select("id, start_time, end_time, notes, status")
    .eq("id", appointmentId)
    .single();
  const afterDay = String((apptAfter as { start_time?: string } | null)?.start_time ?? "").slice(0, 10);
  log(
    "5.db.day",
    afterDay === destDay ? "PASS" : "FAIL",
    `start=${(apptAfter as { start_time?: string } | null)?.start_time}`,
  );

  const { data: linesAfter } = await admin
    .from("appointment_services")
    .select(
      "id, service_id, staff_id, price, vat_rate, duration_minutes, duration_active, duration_processing, need_processing, start_time",
    )
    .eq("appointment_id", appointmentId)
    .order("start_time", { ascending: true });
  const afterFp = fingerprint(linesAfter);
  const sameSnapshot =
    afterFp.length === beforeFp.length &&
    afterFp.every((row, i) => {
      const b = beforeFp[i]!;
      return (
        row.id === b.id &&
        row.service_id === b.service_id &&
        row.staff_id === b.staff_id &&
        row.price === b.price &&
        row.vat_rate === b.vat_rate &&
        row.duration_minutes === b.duration_minutes &&
        row.duration_active === b.duration_active &&
        row.duration_processing === b.duration_processing &&
        row.need_processing === b.need_processing
      );
    });
  const linesOnDest = (linesAfter ?? []).every((l) =>
    String((l as { start_time: string }).start_time).startsWith(destDay),
  );
  log(
    "5.db.snapshot_preserved",
    sameSnapshot && linesOnDest ? "PASS" : "FAIL",
    JSON.stringify({ beforeFp, afterFp, linesOnDest }),
  );

  // Ricarica lista giorno originale / destinazione
  const originStart = `${originDay}T00:00:00`;
  const originEnd = `${originDay}T23:59:59`;
  const { data: originList } = await admin
    .from("appointments")
    .select("id")
    .eq("salon_id", SALON_ID)
    .gte("start_time", originStart)
    .lte("start_time", originEnd)
    .eq("id", appointmentId);
  log(
    "6.reload.origin_absent",
    !(originList ?? []).length ? "PASS" : "FAIL",
    `found=${(originList ?? []).length}`,
  );

  const destStart = `${destDay}T00:00:00`;
  const destEnd = `${destDay}T23:59:59`;
  const { data: destList } = await admin
    .from("appointments")
    .select("id, start_time")
    .eq("salon_id", SALON_ID)
    .gte("start_time", destStart)
    .lte("start_time", destEnd)
    .eq("id", appointmentId);
  log(
    "6.reload.dest_present",
    (destList ?? []).length === 1 ? "PASS" : "FAIL",
    `found=${(destList ?? []).length}`,
  );

  // in_sala block
  await admin.from("appointments").update({ status: "in_sala" }).eq("id", appointmentId);
  const dayAfter = isoDay(new Date(new Date(`${destDay}T12:00:00`).getTime() + 86400000));
  const blocked = await apiJson(baseUrl, jar, `/api/agenda/appointments/${appointmentId}`, {
    method: "PATCH",
    body: JSON.stringify({
      customer_id: customerId,
      start_time: `${dayAfter}T10:00:00`,
    }),
  });
  log(
    "7.in_sala.blocked",
    blocked.status === 409 &&
      String(blocked.json.error ?? "").toLowerCase().includes("in sala")
      ? "PASS"
      : "FAIL",
    `${blocked.status} ${JSON.stringify(blocked.json)}`,
  );

  await cleanup(admin);
  log("8.cleanup", "PASS");

  const failed = results.filter((r) => r.status === "FAIL").length;
  console.log(`\n=== ${failed ? "FAIL" : "PASS"} (${results.length - failed}/${results.length}) ===\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
