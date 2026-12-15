import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { RoleName, UserAccess } from "@/lib/getUserAccess";
import {
  canViewWhatsAppInboundReply,
  unreadAlertReplies,
  unreadListReplies,
  type WhatsAppInboundAssociationStatus,
} from "@/lib/whatsapp/whatsappInboundAssociation";

export { unreadAlertReplies, unreadListReplies };

export type WhatsAppInboundReplyRow = {
  id: number;
  bodyText: string;
  fromPhone: string;
  receivedAt: string;
  associationStatus: WhatsAppInboundAssociationStatus;
  salonId: number | null;
  appointmentId: number | null;
  customerId: string | null;
  /** Nome Cognome solo se associazione certa + customer trovato; altrimenti null. */
  customerFullName: string | null;
  /** Riga UI: `Nome Cognome · “testo”` oppure `Numero non associato · {phone}`. */
  displayLine: string;
  readAt: string | null;
  alertDismissedAt: string | null;
  needsAssociation: boolean;
  appointmentLink: string | null;
};

function formatCustomerFullName(
  firstName: string | null | undefined,
  lastName: string | null | undefined,
): string | null {
  const full = [String(firstName ?? "").trim(), String(lastName ?? "").trim()]
    .filter(Boolean)
    .join(" ")
    .trim();
  return full || null;
}

function buildDisplayLine(input: {
  certainCustomerName: string | null;
  fromPhone: string;
  bodyText: string;
}): string {
  const body = input.bodyText.trim() || "—";
  if (input.certainCustomerName) {
    return `${input.certainCustomerName} · “${body}”`;
  }
  const phone = input.fromPhone.trim() || "—";
  return `Numero non associato · ${phone}`;
}

function mapRow(raw: {
  id: number;
  body_text: string;
  from_phone: string;
  received_at: string;
  association_status: string;
  salon_id: number | null;
  appointment_id: number | null;
  customer_id: string | null;
  read_at: string | null;
  alert_dismissed_at: string | null;
}): Omit<WhatsAppInboundReplyRow, "customerFullName" | "displayLine"> & {
  customerFullName: null;
  displayLine: string;
} {
  const status = raw.association_status as WhatsAppInboundAssociationStatus;
  const appointmentId = raw.appointment_id;
  const certain =
    status === "matched" && appointmentId != null && Number.isFinite(appointmentId);
  const fromPhone = String(raw.from_phone ?? "");
  const bodyText = String(raw.body_text ?? "");

  return {
    id: Number(raw.id),
    bodyText,
    fromPhone,
    receivedAt: String(raw.received_at ?? ""),
    associationStatus: status,
    salonId: raw.salon_id == null ? null : Number(raw.salon_id),
    appointmentId: appointmentId == null ? null : Number(appointmentId),
    customerId: raw.customer_id ? String(raw.customer_id) : null,
    customerFullName: null,
    displayLine: buildDisplayLine({
      certainCustomerName: null,
      fromPhone,
      bodyText,
    }),
    readAt: raw.read_at,
    alertDismissedAt: raw.alert_dismissed_at,
    needsAssociation: status === "needs_salon",
    appointmentLink: certain
      ? `/dashboard/agenda?highlight=${appointmentId}`
      : null,
  };
}

export async function listWhatsAppInboundRepliesForViewer(
  supabase: SupabaseClient,
  access: UserAccess,
  activeSalonId: number | null,
  opts?: { limit?: number },
): Promise<WhatsAppInboundReplyRow[]> {
  const role = access.role as RoleName;
  if (role === "cliente" || role === "magazzino") return [];

  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 100);
  const receptionSalonId = access.staffSalonId ?? access.defaultSalonId;

  const { data, error } = await supabase
    .from("whatsapp_inbound_replies")
    .select(
      "id, body_text, from_phone, received_at, association_status, salon_id, appointment_id, customer_id, read_at, alert_dismissed_at",
    )
    .order("received_at", { ascending: false })
    .limit(200);

  if (error) {
    console.error("[whatsapp-inbound] list", error);
    throw new Error("Impossibile caricare le risposte WhatsApp");
  }

  const rows = (data ?? []).map(mapRow).filter((row) =>
    canViewWhatsAppInboundReply({
      role,
      receptionSalonId,
      activeSalonId,
      associationStatus: row.associationStatus,
      salonId: row.salonId,
    }),
  );

  const limited = rows.slice(0, limit);

  // Una sola query nomi: solo customer_id con associazione certa (matched).
  const certainCustomerIds = [
    ...new Set(
      limited
        .filter(
          (r) =>
            r.associationStatus === "matched" &&
            r.customerId != null &&
            r.customerId.length > 0,
        )
        .map((r) => r.customerId as string),
    ),
  ];

  const nameById = new Map<string, string>();
  if (certainCustomerIds.length > 0) {
    const { data: customers, error: custErr } = await supabase
      .from("customers")
      .select("id, first_name, last_name")
      .in("id", certainCustomerIds);

    if (custErr) {
      console.error("[whatsapp-inbound] customer names", custErr);
    } else {
      for (const c of customers ?? []) {
        const full = formatCustomerFullName(
          c.first_name as string | null,
          c.last_name as string | null,
        );
        if (full) nameById.set(String(c.id), full);
      }
    }
  }

  return limited.map((row) => {
    const certainName =
      row.associationStatus === "matched" && row.customerId
        ? (nameById.get(row.customerId) ?? null)
        : null;
    return {
      ...row,
      customerFullName: certainName,
      displayLine: buildDisplayLine({
        certainCustomerName: certainName,
        fromPhone: row.fromPhone,
        bodyText: row.bodyText,
      }),
    };
  });
}
