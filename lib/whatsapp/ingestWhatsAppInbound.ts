import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  resolveWhatsAppInboundAssociation,
  type InboundReminderCandidate,
} from "@/lib/whatsapp/whatsappInboundAssociation";
import {
  parseWhatsAppInboundMessages,
  providerTimestampToIso,
  type ParsedWhatsAppInboundMessage,
} from "@/lib/whatsapp/whatsappInboundParse";
import {
  normalizePhoneForWhatsAppTo,
  whatsAppPhonesEquivalent,
} from "@/lib/whatsapp/normalizeWhatsAppPhone";

export type IngestInboundResult = {
  inserted: number;
  duplicates: number;
  skipped: number;
  errors: number;
};

function isUniqueViolation(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  if (String(err.code) === "23505") return true;
  const m = (err.message ?? "").toLowerCase();
  return m.includes("duplicate") || m.includes("unique constraint");
}

/** Finestra candidati: reminder inviato di recente; appuntamento ancora rilevante. */
const REMINDER_SENT_LOOKBACK_MS = 72 * 60 * 60 * 1000;
/** Passato recente (no-show / ritardi) + futuro fino a ~una settimana (reminder ~24h prima). */
const APPOINTMENT_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const APPOINTMENT_LOOKAHEAD_MS = 7 * 24 * 60 * 60 * 1000;

async function loadSalonIdsForPhoneNumberId(
  supabase: SupabaseClient,
  phoneNumberId: string,
): Promise<number[]> {
  const pid = phoneNumberId.trim();
  if (!pid) return [];

  const { data, error } = await supabase
    .from("salon_whatsapp_settings")
    .select("salon_id, phone_number_id")
    .eq("phone_number_id", pid);

  if (error) {
    console.error("[whatsapp-inbound] salon lookup", error);
    return [];
  }

  return (data ?? [])
    .map((r) => Number(r.salon_id))
    .filter((id) => Number.isFinite(id) && id > 0);
}

async function loadReminderCandidates(
  supabase: SupabaseClient,
  fromPhone: string,
  salonIds: number[],
  now: Date,
): Promise<InboundReminderCandidate[]> {
  if (salonIds.length === 0) return [];

  const sinceIso = new Date(now.getTime() - REMINDER_SENT_LOOKBACK_MS).toISOString();

  const { data, error } = await supabase
    .from("appointment_whatsapp_reminders")
    .select("id, appointment_id, salon_id, customer_id, phone, status, sent_at")
    .in("salon_id", salonIds)
    .eq("status", "sent")
    .gte("sent_at", sinceIso);

  if (error) {
    console.error("[whatsapp-inbound] reminder candidates", error);
    return [];
  }

  const phoneMatched = (data ?? []).filter((row) =>
    whatsAppPhonesEquivalent(String(row.phone ?? ""), fromPhone),
  );
  if (phoneMatched.length === 0) return [];

  const appointmentIds = [
    ...new Set(
      phoneMatched
        .map((r) => Number(r.appointment_id))
        .filter((id) => Number.isFinite(id) && id > 0),
    ),
  ];

  const { data: appts, error: apptErr } = await supabase
    .from("appointments")
    .select("id, start_time, status")
    .in("id", appointmentIds)
    .eq("status", "scheduled");

  if (apptErr) {
    console.error("[whatsapp-inbound] appointment candidates", apptErr);
    return [];
  }

  const apptById = new Map(
    (appts ?? []).map((a) => [Number(a.id), a] as const),
  );

  const out: InboundReminderCandidate[] = [];
  for (const row of phoneMatched) {
    const appointmentId = Number(row.appointment_id);
    const appt = apptById.get(appointmentId);
    if (!appt) continue;

    const startMs = new Date(String(appt.start_time ?? "")).getTime();
    if (!Number.isFinite(startMs)) continue;
    if (startMs < now.getTime() - APPOINTMENT_LOOKBACK_MS) continue;
    if (startMs > now.getTime() + APPOINTMENT_LOOKAHEAD_MS) continue;

    out.push({
      reminderId: Number(row.id),
      appointmentId,
      salonId: Number(row.salon_id),
      customerId: String(row.customer_id),
    });
  }

  return out;
}

export async function ingestOneWhatsAppInbound(
  supabase: SupabaseClient,
  msg: ParsedWhatsAppInboundMessage,
  now = new Date(),
): Promise<"inserted" | "duplicate" | "error"> {
  const salonIds = await loadSalonIdsForPhoneNumberId(supabase, msg.phoneNumberId);
  const candidates = await loadReminderCandidates(
    supabase,
    msg.fromPhone,
    salonIds,
    now,
  );
  const association = resolveWhatsAppInboundAssociation({
    salonIdsForPhoneNumberId: salonIds,
    candidates,
  });

  const providerTs = providerTimestampToIso(msg.providerTimestamp, now);

  const { error } = await supabase.from("whatsapp_inbound_replies").insert({
    provider_message_id: msg.providerMessageId,
    phone_number_id: msg.phoneNumberId,
    from_phone: msg.fromPhone,
    body_text: msg.bodyText,
    provider_timestamp: providerTs,
    received_at: now.toISOString(),
    association_status: association.status,
    salon_id: association.salonId,
    appointment_id: association.appointmentId,
    customer_id: association.customerId,
    reminder_id: association.reminderId,
  });

  if (error) {
    if (isUniqueViolation(error)) return "duplicate";
    console.error("[whatsapp-inbound] insert", error);
    return "error";
  }

  return "inserted";
}

/**
 * Processa messaggi inbound dal payload webhook. Nessuna risposta in uscita.
 * Non modifica reminder né stato appuntamento.
 */
export async function ingestWhatsAppInboundFromPayload(
  supabase: SupabaseClient,
  payload: unknown,
  now = new Date(),
): Promise<IngestInboundResult> {
  const messages = parseWhatsAppInboundMessages(payload);
  let inserted = 0;
  let duplicates = 0;
  let skipped = 0;
  let errors = 0;

  for (const msg of messages) {
    if (!normalizePhoneForWhatsAppTo(msg.fromPhone)) {
      skipped += 1;
      continue;
    }
    const r = await ingestOneWhatsAppInbound(supabase, msg, now);
    if (r === "inserted") inserted += 1;
    else if (r === "duplicate") duplicates += 1;
    else errors += 1;
  }

  return { inserted, duplicates, skipped, errors };
}
