import type { UserAccess } from "@/lib/getUserAccess";

export type CassaSalonAccessOk = { ok: true; salonId: number };
export type CassaSalonAccessFail = {
  ok: false;
  status: 400 | 403;
  error: string;
};

/**
 * Stesso gate delle altre route Cassa: reception forzata sulla sede staff,
 * coordinator/magazzino su allowedSalonIds.
 */
export function assertCassaSalonAccess(
  access: UserAccess,
  requestedSalonId: number | null,
): CassaSalonAccessOk | CassaSalonAccessFail {
  const role = access.role;
  if (!["reception", "coordinator", "magazzino"].includes(role)) {
    return { ok: false, status: 403, error: "Non autorizzato" };
  }

  if (role === "reception") {
    const sid = access.staffSalonId;
    if (!sid || sid <= 0) {
      return { ok: false, status: 403, error: "Sede reception non configurata" };
    }
    if (
      requestedSalonId != null &&
      Number.isFinite(requestedSalonId) &&
      requestedSalonId > 0 &&
      requestedSalonId !== sid
    ) {
      return { ok: false, status: 403, error: "salon_id non consentito" };
    }
    return { ok: true, salonId: sid };
  }

  if (
    requestedSalonId == null ||
    !Number.isFinite(requestedSalonId) ||
    requestedSalonId <= 0
  ) {
    return { ok: false, status: 400, error: "salon_id obbligatorio" };
  }
  if (!access.allowedSalonIds.includes(requestedSalonId)) {
    return { ok: false, status: 403, error: "salon_id non consentito" };
  }
  return { ok: true, salonId: requestedSalonId };
}
