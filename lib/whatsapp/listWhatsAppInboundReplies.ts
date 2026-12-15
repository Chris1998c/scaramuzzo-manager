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
  readAt: string | null;
  alertDismissedAt: string | null;
  needsAssociation: boolean;
  appointmentLink: string | null;
};

function mapRow(raw: {
  id: number;
  body_text: string;
  from_phone: string;
  received_at: string;
  association_status: string;
  salon_id: number | null;
  appointment_id: number | null;
  read_at: string | null;
  alert_dismissed_at: string | null;
}): WhatsAppInboundReplyRow {
  const status = raw.association_status as WhatsAppInboundAssociationStatus;
  const appointmentId = raw.appointment_id;
  const certain =
    status === "matched" && appointmentId != null && Number.isFinite(appointmentId);

  return {
    id: Number(raw.id),
    bodyText: String(raw.body_text ?? ""),
    fromPhone: String(raw.from_phone ?? ""),
    receivedAt: String(raw.received_at ?? ""),
    associationStatus: status,
    salonId: raw.salon_id == null ? null : Number(raw.salon_id),
    appointmentId: appointmentId == null ? null : Number(appointmentId),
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
      "id, body_text, from_phone, received_at, association_status, salon_id, appointment_id, read_at, alert_dismissed_at",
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

  // Coordinator: needs_salon sempre visibili (anche se active salon diverso).
  // Già incluso da canView. Reception filtrata. Limite dopo filtro.
  return rows.slice(0, limit);
}
