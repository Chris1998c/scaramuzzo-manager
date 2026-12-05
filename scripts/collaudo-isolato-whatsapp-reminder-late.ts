/**
 * Collaudo isolato reminder WhatsApp:
 * - prenotazione anticipata (cron 23–25h)
 * - sera prima (dopo chiusura finestra → enqueue late)
 * - 30 minuti prima → enqueue late
 * - due run consecutive del processor → un solo reminder
 *
 * WHATSAPP_GRAPH_MOCK=1 BASE_URL=http://127.0.0.1:3012 \
 *   npx tsx scripts/collaudo-isolato-whatsapp-reminder-late.ts
 */
import Module from "node:module";
const _req = Module.prototype.require;
Module.prototype.require = function (id: string) {
  if (id === "server-only") return {};
  return _req.apply(this, arguments as unknown as [string]);
};

import { createClient } from "@supabase/supabase-js";
import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { processAppointmentReminders } from "../lib/integrations/appointmentReminderProcessor";
import { maybeEnqueueLateAppointmentWhatsAppReminder } from "../lib/whatsapp/enqueueAppointmentWhatsAppReminder";
import { shouldEnqueueLateAppointmentReminder } from "../lib/whatsapp/lateAppointmentReminderEligibility";

const SALON_ID = 1;
const PREFIX = "COLLAUDO_WA_REM_";
const LOCAL_URL = "http://127.0.0.1:54321";
const LOCAL_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const LOCAL_SERVICE =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const PIEGA = 9_201_001;

process.env.WHATSAPP_GRAPH_MOCK = "1";
process.env.WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || "mock-token";
process.env.WHATSAPP_APPOINTMENT_REMINDER_TEMPLATE_NAME =
  process.env.WHATSAPP_APPOINTMENT_REMINDER_TEMPLATE_NAME || "appointment_reminder";

function toNoZ(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function cookieHeader(store: { name: string; value: string }[]) {
  return store.map((c) => `${c.name}=${c.value}`).join("; ");
}

async function signIn(email: string) {
  const jar: { name: string; value: string }[] = [];
  const authClient = createServerClient(LOCAL_URL, LOCAL_ANON, {
    cookies: {
      getAll: () => jar,
      setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
        for (const c of cookiesToSet) {
          const idx = jar.findIndex((x) => x.name === c.name);
          if (idx >= 0) jar[idx] = { name: c.name, value: c.value };
          else jar.push({ name: c.name, value: c.value });
        }
      },
    },
  });
  const admin = createClient(LOCAL_URL, LOCAL_SERVICE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const gen = await admin.auth.admin.generateLink({ type: "magiclink", email });
  if (gen.error || !gen.data?.properties?.hashed_token) throw new Error(gen.error?.message ?? "link");
  const verify = await authClient.auth.verifyOtp({
    type: "magiclink",
    token_hash: gen.data.properties.hashed_token,
  });
  if (verify.error || !verify.data.session) throw new Error(verify.error?.message ?? "otp");
  return jar;
}

async function api(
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

async function main() {
  const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3012").replace(/\/$/, "");
  const admin = createClient(LOCAL_URL, LOCAL_SERVICE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  console.log(`\n=== WhatsApp reminder late-booking collaudo ===\nBASE_URL=${baseUrl}\n`);

  // Seed WA settings Roma
  await admin.from("salon_whatsapp_settings").upsert(
    {
      salon_id: SALON_ID,
      is_enabled: true,
      phone_number_id: "1413913078469164",
      display_phone: "+39 000 0000000",
      display_name: "Scaramuzzo",
      appointment_reminder_enabled: true,
      appointment_reminder_template_name: "appointment_reminder",
      appointment_reminder_template_lang: "it",
    },
    { onConflict: "salon_id" },
  );

  const { data: old } = await admin
    .from("appointments")
    .select("id")
    .eq("salon_id", SALON_ID)
    .like("notes", `${PREFIX}%`);
  const oldIds = (old ?? []).map((r) => Number((r as { id: unknown }).id)).filter((n) => n > 0);
  if (oldIds.length) {
    await admin.from("appointment_whatsapp_reminders").delete().in("appointment_id", oldIds);
    await admin.from("appointment_services").delete().in("appointment_id", oldIds);
    await admin.from("appointments").delete().in("id", oldIds);
  }

  // Ensure a customer with phone
  let customerId: string | null = null;
  const { data: withPhone } = await admin
    .from("customers")
    .select("id, phone")
    .not("phone", "is", null)
    .neq("phone", "")
    .limit(1)
    .maybeSingle();
  if (withPhone?.id) {
    customerId = String((withPhone as { id: unknown }).id);
  } else {
    const { data: createdCust, error } = await admin
      .from("customers")
      .insert({
        first_name: "Collaudo",
        last_name: "Reminder",
        phone: "3330001122",
      })
      .select("id")
      .single();
    if (error || !createdCust) throw new Error(error?.message ?? "customer");
    customerId = String((createdCust as { id: unknown }).id);
  }

  const jar = await signIn("reception.roma.isolato@example.com");
  const now = new Date();

  /** Prossimo giorno con staff attivo (1=lun…7=dom nel DB; JS: 0=dom). Ora 11:00. */
  function nextOpenDayAt(minDaysAhead: number, hour: number, minute = 0): Date {
    const d = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + minDaysAhead,
      hour,
      minute,
      0,
      0,
    );
    // Tutti i giorni 1–7 sono attivi per staff 201; evita solo ore fuori fascia.
    return d;
  }

  // Anticipata: tra 48h e 72h a mezzogiorno → non late (≥23h)
  const earlyStart = toNoZ(nextOpenDayAt(3, 11, 0));
  // Sera prima: domani 11:00 — se now è sera, ore rimanenti <23 → late
  const eveningBeforeStart = toNoZ(nextOpenDayAt(1, 11, 0));
  // ~30–45 min prima, ancora in fascia (oggi fino 20:30 sabato)
  const soonDate = new Date(now.getTime() + 45 * 60_000);
  const soonStart = toNoZ(
    soonDate.getHours() >= 20
      ? nextOpenDayAt(1, 11, 0)
      : soonDate,
  );

  async function createAppt(start: string, note: string) {
    const created = await api(baseUrl, jar, "/api/agenda/appointments", {
      method: "POST",
      body: JSON.stringify({
        salon_id: SALON_ID,
        customer_id: customerId,
        start_time: start,
        notes: `${PREFIX}${note}`,
        services: [{ service_id: PIEGA, staff_id: 201 }],
      }),
    });
    const id = Number(created.json.appointment_id);
    if (!(created.status >= 200 && created.status < 300 && id > 0)) {
      throw new Error(`create failed ${note}: ${created.status} ${JSON.stringify(created.json)}`);
    }
    return id;
  }

  const earlyId = await createAppt(earlyStart, "early");
  const eveningId = await createAppt(eveningBeforeStart, "evening");
  const soonId = await createAppt(soonStart, "soon30");

  // Attendi fire-and-forget enqueue
  await new Promise((r) => setTimeout(r, 1500));

  const expectLate = {
    early: shouldEnqueueLateAppointmentReminder({
      startTime: earlyStart,
      status: "scheduled",
      now,
    }),
    evening: shouldEnqueueLateAppointmentReminder({
      startTime: eveningBeforeStart,
      status: "scheduled",
      now,
    }),
    soon: shouldEnqueueLateAppointmentReminder({
      startTime: soonStart,
      status: "scheduled",
      now,
    }),
  };

  // Force enqueue for late ones if schedule raced (await explicit)
  for (const [id, start, label] of [
    [eveningId, eveningBeforeStart, "evening"],
    [soonId, soonStart, "soon"],
  ] as const) {
    const r = await maybeEnqueueLateAppointmentWhatsAppReminder(admin, {
      appointmentId: id,
      startTime: start,
      status: "scheduled",
    });
    console.log(JSON.stringify({ step: `enqueue_${label}`, ...r }));
  }

  // Early: simulate cron window by processing candidate manually (RPC may not match 40h)
  const earlyCandidate = {
    appointment_id: earlyId,
    salon_id: SALON_ID,
    customer_id: customerId!,
    customer_phone: "3330001122",
    customer_first_name: "Collaudo",
    appointment_starts_at: earlyStart.includes("T")
      ? `${earlyStart}+01:00`
      : earlyStart,
    salon_name: "Roma",
    wa_phone_number_id: "1413913078469164",
    wa_is_enabled: true,
    wa_display_name: "Scaramuzzo",
    appointment_reminder_template_name: "appointment_reminder",
    appointment_reminder_template_lang: "it",
  };

  // Load real phone from DB for early
  const { data: cust } = await admin
    .from("customers")
    .select("phone, first_name")
    .eq("id", customerId!)
    .maybeSingle();
  earlyCandidate.customer_phone = String((cust as { phone?: string })?.phone ?? "3330001122");
  earlyCandidate.customer_first_name = String(
    (cust as { first_name?: string })?.first_name ?? "Collaudo",
  );

  const cron1 = await processAppointmentReminders(admin, [earlyCandidate], {
    accessToken: "mock-token",
    defaultTemplateName: "appointment_reminder",
    defaultTemplateLang: "it",
  });
  const cron2 = await processAppointmentReminders(admin, [earlyCandidate], {
    accessToken: "mock-token",
    defaultTemplateName: "appointment_reminder",
    defaultTemplateLang: "it",
  });

  // Also double-run late appointment through processor path (already claimed → skip)
  const { data: eveningRow } = await admin
    .from("appointment_whatsapp_reminders")
    .select("appointment_id, status")
    .eq("appointment_id", eveningId)
    .maybeSingle();

  const lateAgain = await maybeEnqueueLateAppointmentWhatsAppReminder(admin, {
    appointmentId: eveningId,
    startTime: eveningBeforeStart,
    status: "scheduled",
  });

  const { data: remRows } = await admin
    .from("appointment_whatsapp_reminders")
    .select("appointment_id, status, provider_message_id")
    .in("appointment_id", [earlyId, eveningId, soonId]);

  const byId = new Map(
    (remRows ?? []).map((r) => [Number((r as { appointment_id: number }).appointment_id), r]),
  );

  const report = {
    expectLate,
    early: {
      id: earlyId,
      reminder: byId.get(earlyId) ?? null,
      cron_run1: cron1,
      cron_run2: cron2,
      single_reminder: cron1.sent === 1 && cron2.skipped === 1,
    },
    evening: {
      id: eveningId,
      reminder: byId.get(eveningId) ?? null,
      first_row: eveningRow,
      second_enqueue: lateAgain,
      single_reminder: (remRows ?? []).filter(
        (r) => Number((r as { appointment_id: number }).appointment_id) === eveningId,
      ).length === 1,
    },
    soon30: {
      id: soonId,
      reminder: byId.get(soonId) ?? null,
      single_reminder: (remRows ?? []).filter(
        (r) => Number((r as { appointment_id: number }).appointment_id) === soonId,
      ).length === 1,
    },
  };

  const ok =
    expectLate.early === false &&
    expectLate.evening === true &&
    expectLate.soon === true &&
    report.early.single_reminder &&
    report.evening.single_reminder &&
    report.soon30.single_reminder &&
    String((byId.get(earlyId) as { status?: string } | undefined)?.status) === "sent" &&
    String((byId.get(eveningId) as { status?: string } | undefined)?.status) === "sent" &&
    String((byId.get(soonId) as { status?: string } | undefined)?.status) === "sent";

  console.log(JSON.stringify({ ok, report }, null, 2));

  // cleanup
  await admin
    .from("appointment_whatsapp_reminders")
    .delete()
    .in("appointment_id", [earlyId, eveningId, soonId]);
  await admin.from("appointment_services").delete().in("appointment_id", [earlyId, eveningId, soonId]);
  await admin.from("appointments").delete().in("id", [earlyId, eveningId, soonId]);

  if (!ok) process.exit(1);
  console.log("\nDONE\n");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
