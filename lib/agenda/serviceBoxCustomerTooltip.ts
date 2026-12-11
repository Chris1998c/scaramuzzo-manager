/** Tooltip cliente su ServiceBox: nome completo; telefono solo se già presente nei dati agenda. */

export type ServiceBoxCustomerTooltipInput = {
  first_name?: string | null;
  last_name?: string | null;
  phone?: string | null;
};

export function formatServiceBoxCustomerName(
  customer: ServiceBoxCustomerTooltipInput | null | undefined,
): string {
  const full = `${customer?.first_name ?? ""} ${customer?.last_name ?? ""}`.trim();
  return full || "Cliente";
}

/**
 * Testo tooltip: "Nome Cognome" oppure "Nome Cognome · telefono" se phone valorizzato.
 * Nessun fetch: usa solo ciò che è già sul payload agenda.
 */
export function formatServiceBoxCustomerTooltip(
  customer: ServiceBoxCustomerTooltipInput | null | undefined,
): string {
  const name = formatServiceBoxCustomerName(customer);
  const phone = String(customer?.phone ?? "").trim();
  if (!phone) return name;
  return `${name} · ${phone}`;
}
