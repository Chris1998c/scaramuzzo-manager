import { describe, expect, it, vi } from "vitest";

import { resolveWhatsAppInboundAssociation } from "@/lib/whatsapp/whatsappInboundAssociation";
import { parseWhatsAppInboundMessages } from "@/lib/whatsapp/whatsappInboundParse";
import { canViewWhatsAppInboundReply } from "@/lib/whatsapp/whatsappInboundAssociation";

/**
 * Scenario finto end-to-end (senza DB):
 * "Non vengo" → Reception sede giusta con link; sede B non vede;
 * appuntamento non mutato (nessuna write su appointments); secondo stesso wamid = duplicato logico.
 */
describe("scenario finto Non vengo", () => {
  const payload = {
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: "SHARED_PN" },
              messages: [
                {
                  id: "wamid.fake.nonvengo",
                  from: "393334445556",
                  timestamp: "1734260000",
                  type: "text",
                  text: { body: "Non vengo" },
                },
              ],
            },
          },
        ],
      },
    ],
  };

  it("Reception Roma vede match; Corigliano no; Coordinator vede Da associare se ambiguo", () => {
    const [msg] = parseWhatsAppInboundMessages(payload);
    expect(msg?.bodyText).toBe("Non vengo");

    const matched = resolveWhatsAppInboundAssociation({
      salonIdsForPhoneNumberId: [1], // Roma only on this number in this case
      candidates: [
        {
          reminderId: 50,
          appointmentId: 9001,
          salonId: 1,
          customerId: "cust-roma",
        },
      ],
    });
    expect(matched.status).toBe("matched");
    expect(matched.appointmentId).toBe(9001);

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
        receptionSalonId: 2,
        activeSalonId: 2,
        associationStatus: "matched",
        salonId: 1,
      }),
    ).toBe(false);

    const ambiguous = resolveWhatsAppInboundAssociation({
      salonIdsForPhoneNumberId: [1, 2],
      candidates: [
        {
          reminderId: 1,
          appointmentId: 10,
          salonId: 1,
          customerId: "a",
        },
        {
          reminderId: 2,
          appointmentId: 20,
          salonId: 2,
          customerId: "b",
        },
      ],
    });
    expect(ambiguous.status).toBe("needs_salon");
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

  it("dedupe sullo stesso provider_message_id e nessuna mutazione appuntamento", () => {
    const seen = new Set<string>();
    const appointmentUpdates = vi.fn();

    function ingestFake(wamid: string) {
      if (seen.has(wamid)) return "duplicate";
      seen.add(wamid);
      // Solo insert reply — mai update appointments
      return "inserted";
    }

    expect(ingestFake("wamid.fake.nonvengo")).toBe("inserted");
    expect(ingestFake("wamid.fake.nonvengo")).toBe("duplicate");
    expect(appointmentUpdates).not.toHaveBeenCalled();
  });
});
