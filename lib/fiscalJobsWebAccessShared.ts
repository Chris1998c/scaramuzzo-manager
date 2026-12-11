export type RoleNameForFiscalJobs =
  | "coordinator"
  | "reception"
  | "magazzino"
  | "cliente";

/**
 * Accesso pagine tecniche Job fiscali / Bridge (menu + URL).
 * Solo coordinator e magazzino. Reception opera da Cassa (stampa / Emetti / Riprova),
 * senza dashboard job.
 */
export function canAccessFiscalJobsWeb(role: RoleNameForFiscalJobs): boolean {
  return role === "coordinator" || role === "magazzino";
}

/** Azioni operative job fiscali: coordinator e magazzino. */
export function canActOnFiscalJobsWeb(role: RoleNameForFiscalJobs): boolean {
  return role === "coordinator" || role === "magazzino";
}
