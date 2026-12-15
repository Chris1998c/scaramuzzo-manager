import { describe, expect, it } from "vitest";

import {
  parseWhatsAppInboundMessages,
  providerTimestampToIso,
} from "@/lib/whatsapp/whatsappInboundParse";
import { parseWhatsAppStatusEvents } from "@/lib/whatsapp/whatsappDeliveryStatus";

const sampleInboundPayload = {
  object: "whatsapp_business_account",
  entry: [
    {
      changes: [
        {
          value: {
            metadata: { phone_number_id: "PN_ROMA" },
            messages: [
              {
                id: "wamid.inbound.1",
                from: "393331112233",
                timestamp: "1734260000",
                type: "text",
                text: { body: "Non vengo" },
              },
            ],
            statuses: [
              {
                id: "wamid.out.1",
                status: "delivered",
                timestamp: "1734259990",
              },
            ],
          },
        },
      ],
    },
  ],
};

describe("parseWhatsAppInboundMessages", () => {
  it("estrae testo inbound e lascia gli status al parser dedicato", () => {
    const inbound = parseWhatsAppInboundMessages(sampleInboundPayload);
    expect(inbound).toHaveLength(1);
    expect(inbound[0]).toMatchObject({
      providerMessageId: "wamid.inbound.1",
      phoneNumberId: "PN_ROMA",
      fromPhone: "393331112233",
      bodyText: "Non vengo",
    });

    const statuses = parseWhatsAppStatusEvents(sampleInboundPayload);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.providerMessageId).toBe("wamid.out.1");
  });

  it("ignora media e body vuoti", () => {
    expect(
      parseWhatsAppInboundMessages({
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { phone_number_id: "X" },
                  messages: [
                    { id: "1", from: "39333", type: "image", timestamp: "1" },
                    {
                      id: "2",
                      from: "393331112233",
                      type: "text",
                      text: { body: "  " },
                      timestamp: "1",
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ).toEqual([]);
  });
});

describe("providerTimestampToIso", () => {
  it("converte unix Meta", () => {
    expect(providerTimestampToIso("1734260000")).toBe(
      new Date(1734260000 * 1000).toISOString(),
    );
  });
});
