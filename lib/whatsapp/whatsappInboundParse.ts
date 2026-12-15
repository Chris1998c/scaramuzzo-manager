import { normalizePhoneForWhatsAppTo } from "@/lib/whatsapp/normalizeWhatsAppPhone";

export type ParsedWhatsAppInboundMessage = {
  providerMessageId: string;
  phoneNumberId: string;
  fromPhone: string;
  bodyText: string;
  providerTimestamp: string;
};

/**
 * Estrae messaggi inbound (value.messages) dal payload webhook Meta Cloud API.
 * Ignora statuses; solo testo (type=text) con body non vuoto.
 */
export function parseWhatsAppInboundMessages(
  payload: unknown,
): ParsedWhatsAppInboundMessage[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as { entry?: unknown };
  if (!Array.isArray(root.entry)) return [];

  const out: ParsedWhatsAppInboundMessage[] = [];

  for (const entry of root.entry) {
    if (!entry || typeof entry !== "object") continue;
    const changes = (entry as { changes?: unknown }).changes;
    if (!Array.isArray(changes)) continue;

    for (const change of changes) {
      if (!change || typeof change !== "object") continue;
      const value = (change as { value?: unknown }).value;
      if (!value || typeof value !== "object") continue;

      const meta = (value as { metadata?: unknown }).metadata;
      const phoneNumberId =
        meta && typeof meta === "object"
          ? String((meta as { phone_number_id?: unknown }).phone_number_id ?? "").trim()
          : "";

      const messages = (value as { messages?: unknown }).messages;
      if (!Array.isArray(messages)) continue;

      for (const msg of messages) {
        if (!msg || typeof msg !== "object") continue;
        const row = msg as {
          id?: unknown;
          from?: unknown;
          timestamp?: unknown;
          type?: unknown;
          text?: { body?: unknown };
        };

        const id = String(row.id ?? "").trim();
        const fromRaw = String(row.from ?? "").trim();
        const type = String(row.type ?? "").trim().toLowerCase();
        if (!id || !fromRaw || type !== "text") continue;

        const body = String(row.text?.body ?? "").trim();
        if (!body) continue;

        const fromPhone = normalizePhoneForWhatsAppTo(fromRaw);
        if (!fromPhone) continue;

        out.push({
          providerMessageId: id,
          phoneNumberId,
          fromPhone,
          bodyText: body.slice(0, 4000),
          providerTimestamp: String(row.timestamp ?? "").trim(),
        });
      }
    }
  }

  return out;
}

/** Unix Meta → ISO; fallback now se assente/invalido. */
export function providerTimestampToIso(
  providerTimestamp: string,
  now = new Date(),
): string {
  const n = Number(providerTimestamp);
  if (Number.isFinite(n) && n > 0) {
    return new Date(n * 1000).toISOString();
  }
  return now.toISOString();
}
