export type WhatsAppInboundAssociationStatus =
  | "matched"
  | "salon_known"
  | "needs_salon";

export type InboundReminderCandidate = {
  reminderId: number;
  appointmentId: number;
  salonId: number;
  customerId: string;
};

export type WhatsAppInboundAssociation =
  | {
      status: "matched";
      salonId: number;
      appointmentId: number;
      customerId: string;
      reminderId: number;
    }
  | {
      status: "salon_known";
      salonId: number;
      appointmentId: null;
      customerId: string | null;
      reminderId: null;
    }
  | {
      status: "needs_salon";
      salonId: null;
      appointmentId: null;
      customerId: null;
      reminderId: null;
    };

/**
 * Associa una risposta inbound a sede/appuntamento.
 * Link appuntamento solo se un unico candidato; sede ambigua (numero condiviso) → needs_salon.
 */
export function resolveWhatsAppInboundAssociation(input: {
  salonIdsForPhoneNumberId: number[];
  candidates: InboundReminderCandidate[];
}): WhatsAppInboundAssociation {
  const salonIds = [
    ...new Set(
      input.salonIdsForPhoneNumberId.filter(
        (id) => Number.isFinite(id) && id > 0,
      ),
    ),
  ];

  const candidates = input.candidates.filter((c) =>
    salonIds.length === 0 ? false : salonIds.includes(c.salonId),
  );

  if (salonIds.length === 0) {
    return {
      status: "needs_salon",
      salonId: null,
      appointmentId: null,
      customerId: null,
      reminderId: null,
    };
  }

  if (candidates.length === 0) {
    if (salonIds.length === 1) {
      return {
        status: "salon_known",
        salonId: salonIds[0]!,
        appointmentId: null,
        customerId: null,
        reminderId: null,
      };
    }
    return {
      status: "needs_salon",
      salonId: null,
      appointmentId: null,
      customerId: null,
      reminderId: null,
    };
  }

  const candidateSalonIds = [...new Set(candidates.map((c) => c.salonId))];
  if (candidateSalonIds.length > 1) {
    return {
      status: "needs_salon",
      salonId: null,
      appointmentId: null,
      customerId: null,
      reminderId: null,
    };
  }

  const salonId = candidateSalonIds[0]!;
  const uniqueAppointments = [...new Set(candidates.map((c) => c.appointmentId))];
  if (uniqueAppointments.length === 1) {
    const hit = candidates[0]!;
    return {
      status: "matched",
      salonId,
      appointmentId: hit.appointmentId,
      customerId: hit.customerId,
      reminderId: hit.reminderId,
    };
  }

  const customerIds = [...new Set(candidates.map((c) => c.customerId))];
  return {
    status: "salon_known",
    salonId,
    appointmentId: null,
    customerId: customerIds.length === 1 ? customerIds[0]! : null,
    reminderId: null,
  };
}

/** Visibilità Agenda: Reception solo sede certa; needs_salon solo Coordinator. */
export function canViewWhatsAppInboundReply(input: {
  role: string;
  receptionSalonId: number | null;
  activeSalonId: number | null;
  associationStatus: WhatsAppInboundAssociationStatus;
  salonId: number | null;
}): boolean {
  const role = input.role;
  if (role === "cliente" || role === "magazzino") return false;

  if (input.associationStatus === "needs_salon") {
    return role === "coordinator";
  }

  if (input.salonId == null) return false;

  if (role === "reception") {
    return (
      input.receptionSalonId != null && input.salonId === input.receptionSalonId
    );
  }

  if (role === "coordinator") {
    return (
      input.activeSalonId != null && input.salonId === input.activeSalonId
    );
  }

  return false;
}

export function inboundReplyShowsAsNeedsAssociation(
  status: WhatsAppInboundAssociationStatus,
): boolean {
  return status === "needs_salon";
}

export function inboundReplyHasCertainAppointmentLink(
  status: WhatsAppInboundAssociationStatus,
  appointmentId: number | null,
): boolean {
  return status === "matched" && appointmentId != null;
}

/** Avviso in-app: non letti e non ancora dismissati. */
export function unreadAlertReplies<
  T extends { readAt: string | null; alertDismissedAt: string | null },
>(rows: T[]): T[] {
  return rows.filter((r) => !r.readAt && !r.alertDismissedAt);
}

/** Lista non letti: indipendente dal dismiss dell'avviso. */
export function unreadListReplies<T extends { readAt: string | null }>(
  rows: T[],
): T[] {
  return rows.filter((r) => !r.readAt);
}
