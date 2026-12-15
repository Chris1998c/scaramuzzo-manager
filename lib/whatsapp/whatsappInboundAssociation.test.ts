import { describe, expect, it } from "vitest";

import {
  canViewWhatsAppInboundReply,
  inboundReplyHasCertainAppointmentLink,
  resolveWhatsAppInboundAssociation,
  unreadAlertReplies,
  unreadListReplies,
} from "@/lib/whatsapp/whatsappInboundAssociation";

describe("resolveWhatsAppInboundAssociation", () => {
  it("match certo: un solo reminder → Reception con link appuntamento", () => {
    const a = resolveWhatsAppInboundAssociation({
      salonIdsForPhoneNumberId: [1],
      candidates: [
        {
          reminderId: 9,
          appointmentId: 100,
          salonId: 1,
          customerId: "cust-a",
        },
      ],
    });
    expect(a).toEqual({
      status: "matched",
      salonId: 1,
      appointmentId: 100,
      customerId: "cust-a",
      reminderId: 9,
    });
    expect(inboundReplyHasCertainAppointmentLink(a.status, a.appointmentId)).toBe(
      true,
    );
  });

  it("numero condiviso con candidati su sedi diverse → Da associare (solo Coordinator)", () => {
    const a = resolveWhatsAppInboundAssociation({
      salonIdsForPhoneNumberId: [1, 2],
      candidates: [
        {
          reminderId: 1,
          appointmentId: 10,
          salonId: 1,
          customerId: "c1",
        },
        {
          reminderId: 2,
          appointmentId: 20,
          salonId: 2,
          customerId: "c2",
        },
      ],
    });
    expect(a.status).toBe("needs_salon");
    expect(a.salonId).toBeNull();
    expect(a.appointmentId).toBeNull();
  });

  it("sede unica senza candidato → salon_known senza link", () => {
    const a = resolveWhatsAppInboundAssociation({
      salonIdsForPhoneNumberId: [1],
      candidates: [],
    });
    expect(a).toMatchObject({
      status: "salon_known",
      salonId: 1,
      appointmentId: null,
    });
  });
});

describe("visibilità Reception vs Coordinator + non letti dopo dismiss", () => {
  it("Reception vede solo la sua sede; non vede needs_salon; nessuna cross-sede", () => {
    expect(
      canViewWhatsAppInboundReply({
        role: "reception",
        receptionSalonId: 1,
        activeSalonId: 1,
        associationStatus: "matched",
        salonId: 1,
      }),
    ).toBe(true);

    expect(
      canViewWhatsAppInboundReply({
        role: "reception",
        receptionSalonId: 1,
        activeSalonId: 1,
        associationStatus: "matched",
        salonId: 2,
      }),
    ).toBe(false);

    expect(
      canViewWhatsAppInboundReply({
        role: "reception",
        receptionSalonId: 1,
        activeSalonId: 1,
        associationStatus: "needs_salon",
        salonId: null,
      }),
    ).toBe(false);

    expect(
      canViewWhatsAppInboundReply({
        role: "coordinator",
        receptionSalonId: null,
        activeSalonId: 1,
        associationStatus: "needs_salon",
        salonId: null,
      }),
    ).toBe(true);
  });

  it("dopo dismiss avviso la lista non letti resta", () => {
    const rows = [
      {
        id: 1,
        readAt: null as string | null,
        alertDismissedAt: new Date().toISOString() as string | null,
      },
    ];
    expect(unreadAlertReplies(rows)).toHaveLength(0);
    expect(unreadListReplies(rows)).toHaveLength(1);
  });
});
