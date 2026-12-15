/**
 * Destinatario / mittente Meta Graph: solo cifre, prefisso paese IT (39) senza +.
 * Es. 3895817411 → 393895817411; +393895817411 → 393895817411.
 * Modulo senza server-only (usabile da parser webhook e test).
 */
export function normalizePhoneForWhatsAppTo(phoneRaw: string): string | null {
  let d = phoneRaw.replace(/\D/g, "");
  if (!d) return null;
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0") && d.length >= 10) d = d.slice(1);

  if (d.startsWith("39") && d.length >= 11) {
    return d.length <= 15 ? d : null;
  }

  if (/^3\d{8,}$/.test(d)) {
    const international = `39${d}`;
    return international.length <= 15 ? international : null;
  }

  if (d.length >= 8 && d.length <= 15) return d;
  return null;
}

/** Mascheramento per log (mai OTP/token). */
export function maskWhatsAppToDigits(toDigits: string): string {
  const d = toDigits.replace(/\D/g, "");
  if (d.length <= 4) return "****";
  return `${d.slice(0, 2)}***${d.slice(-3)}`;
}

/** Equivalenza tra numeri reminder/customer e from Meta (stesso mobile IT). */
export function whatsAppPhonesEquivalent(a: string, b: string): boolean {
  const na = normalizePhoneForWhatsAppTo(a);
  const nb = normalizePhoneForWhatsAppTo(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const strip39 = (d: string) => (d.startsWith("39") && d.length >= 11 ? d.slice(2) : d);
  return strip39(na) === strip39(nb);
}
