/**
 * Race: conferma prenotazione tardiva + cron sullo stesso appuntamento.
 * Verifica una sola chiamata al mock Meta (file counter).
 *
 * NODE_PATH=/tmp/wa-stubs WHATSAPP_GRAPH_MOCK=1 \
 *   npx tsx scripts/collaudo-isolato-whatsapp-reminder-race.ts
 */
import Module from "node:module";
const _req = Module.prototype.require;
Module.prototype.require = function (id: string) {
  if (id === "server-only") return {};
  return _req.apply(this, arguments as unknown as [string]);
};

import fs from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { processAppointmentReminders } from "../lib/integrations/appointmentReminderProcessor";
import { maybeEnqueueLateAppointmentWhatsAppReminder } from "../lib/whatsapp/enqueueAppointmentWhatsAppReminder";
import { agendaStartTimeEuropeRomeToUtcMs } from "../lib/whatsapp/lateAppointmentReminderEligibility";

const SALON_ID = 1;
const PREFIX = "COLLAUDO_WA_RACE_";
const COUNT_FILE = "/tmp/wa-meta-mock-count.txt";
const LOCAL_URL = "http://127.0.0.1:54321";
const LOCAL_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const LOCAL_SERVICE =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const PIEGA = 9_201_001;

process.env.WHATSAPP_GRAPH_MOCK = "1";
process.env.WHATSAPP_ACCESS_TOKEN = "mock-token";
process.env.WHATSAPP_APPOINTMENT_REMINDER_TEMPLATE_NAME = "appointment_reminder";
process.env.WHATSAPP_GRAPH_MOCK_COUNT_FILE = COUNT_FILE;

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

  console.log(`\n=== WA reminder race (confirm + cron) ===\n`);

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

  const { data: withPhone } = await admin
    .from("customers")
    .select("id, phone, first_name")
    .not("phone", "is", null)
    .neq("phone", "")
    .limit(1)
    .maybeSingle();
  const customerId = String((withPhone as { id?: unknown } | null)?.id ?? "");
  const phone = String((withPhone as { phone?: unknown } | null)?.phone ?? "3330001122");
  const firstName = String((withPhone as { first_name?: unknown } | null)?.first_name ?? "Cliente");
  if (!customerId) throw new Error("no customer with phone");

  const jar = await signIn("reception.roma.isolato@example.com");
  const now = new Date();
  let start = new Date(now.getTime() + 2 * 3600_000);
  if (start.getHours() >= 20) {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 11, 0, 0, 0);
  }
  const startStr = toNoZ(start);

  const created = await api(baseUrl, jar, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({
      salon_id: SALON_ID,
      customer_id: customerId,
      start_time: startStr,
      notes: `${PREFIX}race`,
      services: [{ service_id: PIEGA, staff_id: 201 }],
    }),
  });
  const appointmentId = Number(created.json.appointment_id);
  if (!(created.status >= 200 && created.status < 300 && appointmentId > 0)) {
    throw new Error(`create failed ${created.status} ${JSON.stringify(created.json)}`);
  }

  // Reset after possible fire-and-forget from API, then race both paths cold.
  await new Promise((r) => setTimeout(r, 800));
  await admin.from("appointment_whatsapp_reminders").delete().eq("appointment_id", appointmentId);
  fs.writeFileSync(COUNT_FILE, "0");

  const startsAtIso = new Date(agendaStartTimeEuropeRomeToUtcMs(startStr)).toISOString();
  const candidate = {
    appointment_id: appointmentId,
    salon_id: SALON_ID,
    customer_id: customerId,
    customer_phone: phone,
    customer_first_name: firstName,
    appointment_starts_at: startsAtIso,
    salon_name: "Roma",
    wa_phone_number_id: "1413913078469164",
    wa_is_enabled: true,
    wa_display_name: "Scaramuzzo",
    appointment_reminder_template_name: "appointment_reminder",
    appointment_reminder_template_lang: "it",
  };

  const [confirmRes, cronRes] = await Promise.all([
    maybeEnqueueLateAppointmentWhatsAppReminder(admin, {
      appointmentId,
      startTime: startStr,
      status: "scheduled",
    }),
    processAppointmentReminders(admin, [candidate], {
      accessToken: "mock-token",
      defaultTemplateName: "appointment_reminder",
      defaultTemplateLang: "it",
    }),
  ]);

  const metaCalls = Number(fs.readFileSync(COUNT_FILE, "utf8")) || 0;
  const { data: remRows } = await admin
    .from("appointment_whatsapp_reminders")
    .select("appointment_id, status, provider_message_id")
    .eq("appointment_id", appointmentId);

  const remCount = (remRows ?? []).length;
  const sentStatus = String((remRows?.[0] as { status?: string } | undefined)?.status ?? "");
  const totalSent =
    (confirmRes.ok && confirmRes.enqueued ? confirmRes.sent : 0) + cronRes.sent;
  const totalSkipped =
    (confirmRes.ok && confirmRes.enqueued ? confirmRes.skipped : 0) + cronRes.skipped;

  const ok =
    remCount === 1 &&
    sentStatus === "sent" &&
    metaCalls === 1 &&
    totalSent === 1 &&
    totalSkipped === 1;

  console.log(
    JSON.stringify(
      {
        ok,
        appointmentId,
        start: startStr,
        confirmRes,
        cronRes,
        remCount,
        sentStatus,
        meta_mock_calls: metaCalls,
      },
      null,
      2,
    ),
  );

  await admin.from("appointment_whatsapp_reminders").delete().eq("appointment_id", appointmentId);
  await admin.from("appointment_services").delete().eq("appointment_id", appointmentId);
  await admin.from("appointments").delete().eq("id", appointmentId);

  if (!ok) process.exit(1);
  console.log("\nDONE\n");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
