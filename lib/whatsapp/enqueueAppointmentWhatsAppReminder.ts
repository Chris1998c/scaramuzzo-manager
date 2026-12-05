import type { SupabaseClient } from "@supabase/supabase-js";

import {
  processAppointmentReminders,
  type ReminderCandidateRow,
} from "@/lib/integrations/appointmentReminderProcessor";
import {
  agendaStartTimeEuropeRomeToUtcMs,
  shouldEnqueueLateAppointmentReminder,
} from "@/lib/whatsapp/lateAppointmentReminderEligibility";

export type EnqueueAppointmentReminderResult =
  | { ok: true; enqueued: false; reason: string }
  | {
      ok: true;
      enqueued: true;
      processed: number;
      sent: number;
      skipped: number;
      failed: number;
    }
  | { ok: false; error: string };

function reminderEnv() {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN?.trim() ?? "";
  const defaultTemplateName =
    process.env.WHATSAPP_APPOINTMENT_REMINDER_TEMPLATE_NAME?.trim() ?? "";
  const defaultTemplateLang =
    process.env.WHATSAPP_APPOINTMENT_REMINDER_TEMPLATE_LANG?.trim() ||
    process.env.WHATSAPP_OTP_TEMPLATE_LANG?.trim() ||
    "it";
  return { accessToken, defaultTemplateName, defaultTemplateLang };
}

/**
 * Carica il candidato nello stesso shape dell'RPC cron e invia tramite
 * processAppointmentReminders (claim UNIQUE + template Meta).
 */
export async function loadAppointmentReminderCandidate(
  supabase: SupabaseClient,
  appointmentId: number,
): Promise<ReminderCandidateRow | null> {
  const { data: appt, error: apptErr } = await supabase
    .from("appointments")
    .select("id, salon_id, customer_id, start_time, status")
    .eq("id", appointmentId)
    .maybeSingle();
  if (apptErr || !appt) return null;

  const salonId = Number((appt as { salon_id?: unknown }).salon_id);
  const customerId = String((appt as { customer_id?: unknown }).customer_id ?? "");
  const startTime = String((appt as { start_time?: unknown }).start_time ?? "");
  const status = String((appt as { status?: unknown }).status ?? "");
  if (!Number.isFinite(salonId) || !customerId || !startTime) return null;

  const [{ data: customer }, { data: salon }, { data: wa }] = await Promise.all([
    supabase
      .from("customers")
      .select("phone, first_name")
      .eq("id", customerId)
      .maybeSingle(),
    supabase.from("salons").select("name").eq("id", salonId).maybeSingle(),
    supabase
      .from("salon_whatsapp_settings")
      .select(
        "is_enabled, phone_number_id, display_name, appointment_reminder_enabled, appointment_reminder_template_name, appointment_reminder_template_lang",
      )
      .eq("salon_id", salonId)
      .maybeSingle(),
  ]);

  if (!customer || !salon || !wa) return null;
  if ((wa as { appointment_reminder_enabled?: boolean }).appointment_reminder_enabled === false) {
    return null;
  }

  const phone = String((customer as { phone?: unknown }).phone ?? "").trim();
  if (!phone) return null;

  // scheduled_for come timestamptz Rome-aware: ISO UTC da wall-clock Rome
  const startMs = agendaStartTimeEuropeRomeToUtcMs(startTime);
  const appointmentStartsAt = Number.isFinite(startMs)
    ? new Date(startMs).toISOString()
    : startTime;

  return {
    appointment_id: Number((appt as { id: unknown }).id),
    salon_id: salonId,
    customer_id: customerId,
    customer_phone: phone,
    customer_first_name: String((customer as { first_name?: unknown }).first_name ?? ""),
    appointment_starts_at: appointmentStartsAt,
    salon_name: String((salon as { name?: unknown }).name ?? ""),
    wa_phone_number_id: String((wa as { phone_number_id?: unknown }).phone_number_id ?? ""),
    wa_is_enabled: (wa as { is_enabled?: boolean }).is_enabled === true,
    wa_display_name: String((wa as { display_name?: unknown }).display_name ?? ""),
    appointment_reminder_template_name:
      ((wa as { appointment_reminder_template_name?: string | null })
        .appointment_reminder_template_name ?? null),
    appointment_reminder_template_lang:
      ((wa as { appointment_reminder_template_lang?: string | null })
        .appointment_reminder_template_lang ?? null),
  };
}

/**
 * Se la prenotazione è futura ma fuori dalla finestra cron 23–25h, mette in coda
 * e tenta l'invio subito (idempotente su appointment_whatsapp_reminders).
 */
export async function maybeEnqueueLateAppointmentWhatsAppReminder(
  supabase: SupabaseClient,
  args: { appointmentId: number; startTime: string; status: string },
): Promise<EnqueueAppointmentReminderResult> {
  if (
    !shouldEnqueueLateAppointmentReminder({
      startTime: args.startTime,
      status: args.status,
    })
  ) {
    return { ok: true, enqueued: false, reason: "outside_late_window_or_excluded" };
  }

  const env = reminderEnv();
  if (!env.accessToken) {
    return { ok: false, error: "WHATSAPP_ACCESS_TOKEN mancante" };
  }
  if (!env.defaultTemplateName && process.env.WHATSAPP_GRAPH_MOCK !== "1") {
    // Con mock consentiamo template da salone; senza mock serve almeno env o salone.
  }

  const row = await loadAppointmentReminderCandidate(supabase, args.appointmentId);
  if (!row) {
    return { ok: true, enqueued: false, reason: "candidate_unavailable" };
  }

  const templateOk =
    String(row.appointment_reminder_template_name ?? "").trim() ||
    env.defaultTemplateName;
  if (!templateOk) {
    return { ok: false, error: "Template reminder non configurato" };
  }

  try {
    const result = await processAppointmentReminders(supabase, [row], {
      accessToken: env.accessToken || "mock",
      defaultTemplateName: env.defaultTemplateName || templateOk,
      defaultTemplateLang: env.defaultTemplateLang,
    });
    return {
      ok: true,
      enqueued: true,
      processed: result.processed,
      sent: result.sent,
      skipped: result.skipped,
      failed: result.failed,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[whatsapp-reminder] late enqueue failed", {
      appointmentId: args.appointmentId,
      error: msg,
    });
    return { ok: false, error: msg };
  }
}

/** Fire-and-forget dopo create: non blocca / non fallisce la prenotazione. */
export function scheduleLateAppointmentWhatsAppReminder(
  supabase: SupabaseClient,
  args: { appointmentId: number; startTime: string; status: string },
): void {
  void maybeEnqueueLateAppointmentWhatsAppReminder(supabase, args).then(
    (r) => {
      if (!r.ok) {
        console.warn("[whatsapp-reminder] late enqueue:", r.error);
      }
    },
    (err) => {
      console.warn("[whatsapp-reminder] late enqueue threw:", err);
    },
  );
}
