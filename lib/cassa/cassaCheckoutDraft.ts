/**
 * Bozza Cassa: payload condiviso (cloud per salone+appuntamento) + migrazione localStorage.
 * Chiave locale legacy: utente + sede + appuntamento.
 */

export type CassaDraftPaymentMethod = "cash" | "card";

export type CassaDraftLine = {
  kind: "service" | "product";
  id: number;
  name: string;
  unitPrice: number;
  listPrice: number;
  qty: number;
  staffId: number | null;
  accentHex?: string;
};

export type CassaCheckoutDraftV1 = {
  v: 1;
  appointmentId: number;
  salonId: number;
  userId: string;
  updatedAt: number;
  items: CassaDraftLine[];
  paymentMethod: CassaDraftPaymentMethod;
  globalDiscountEur: number;
  globalDiscountPct: number | null;
};

export type CassaDraftKeyParts = {
  userId: string;
  salonId: number;
  appointmentId: number;
};

const STORAGE_PREFIX = "sm_cassa_draft:v1:";

export function cassaCheckoutDraftKey(parts: CassaDraftKeyParts): string {
  return `${STORAGE_PREFIX}${parts.userId}:${parts.salonId}:${parts.appointmentId}`;
}

function isFiniteId(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function normalizeLine(raw: unknown): CassaDraftLine | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const kind = o.kind === "service" || o.kind === "product" ? o.kind : null;
  const id = Number(o.id);
  const qty = Math.max(1, Math.trunc(Number(o.qty) || 1));
  const unitPrice = Number(o.unitPrice);
  const listPrice = Number(o.listPrice);
  if (!kind || !isFiniteId(id)) return null;
  if (!Number.isFinite(unitPrice) || unitPrice < 0) return null;
  if (!Number.isFinite(listPrice) || listPrice < 0) return null;
  const staffRaw = o.staffId;
  const staffId =
    staffRaw == null || staffRaw === ""
      ? null
      : Number.isFinite(Number(staffRaw)) && Number(staffRaw) > 0
        ? Number(staffRaw)
        : null;
  const accentHex =
    typeof o.accentHex === "string" && o.accentHex.trim()
      ? o.accentHex.trim()
      : undefined;
  return {
    kind,
    id,
    name: String(o.name ?? (kind === "service" ? "Servizio" : "Prodotto")),
    unitPrice,
    listPrice,
    qty,
    staffId,
    ...(accentHex ? { accentHex } : {}),
  };
}

export function parseCassaCheckoutDraft(
  raw: string | null | undefined,
  expect: CassaDraftKeyParts,
): CassaCheckoutDraftV1 | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as Partial<CassaCheckoutDraftV1>;
    if (data?.v !== 1) return null;
    if (String(data.userId ?? "") !== expect.userId) return null;
    if (Number(data.salonId) !== expect.salonId) return null;
    if (Number(data.appointmentId) !== expect.appointmentId) return null;
    if (!Array.isArray(data.items)) return null;
    const items = data.items
      .map(normalizeLine)
      .filter((x): x is CassaDraftLine => x != null);
    const paymentMethod =
      data.paymentMethod === "card" || data.paymentMethod === "cash"
        ? data.paymentMethod
        : "cash";
    const globalDiscountEur = Math.max(0, Number(data.globalDiscountEur) || 0);
    const pctRaw = data.globalDiscountPct;
    const globalDiscountPct =
      pctRaw == null || pctRaw === ("" as unknown)
        ? null
        : Number.isFinite(Number(pctRaw))
          ? Math.min(100, Math.max(0, Number(pctRaw)))
          : null;
    return {
      v: 1,
      appointmentId: expect.appointmentId,
      salonId: expect.salonId,
      userId: expect.userId,
      updatedAt: Number(data.updatedAt) || Date.now(),
      items,
      paymentMethod,
      globalDiscountEur,
      globalDiscountPct,
    };
  } catch {
    return null;
  }
}

export function readCassaCheckoutDraft(
  parts: CassaDraftKeyParts,
  storage: Pick<Storage, "getItem"> | null = typeof window !== "undefined"
    ? window.localStorage
    : null,
): CassaCheckoutDraftV1 | null {
  if (!storage) return null;
  if (!parts.userId || !isFiniteId(parts.salonId) || !isFiniteId(parts.appointmentId)) {
    return null;
  }
  return parseCassaCheckoutDraft(
    storage.getItem(cassaCheckoutDraftKey(parts)),
    parts,
  );
}

export function writeCassaCheckoutDraft(
  draft: Omit<CassaCheckoutDraftV1, "v" | "updatedAt"> & {
    updatedAt?: number;
  },
  storage: Pick<Storage, "setItem"> | null = typeof window !== "undefined"
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  if (
    !draft.userId ||
    !isFiniteId(draft.salonId) ||
    !isFiniteId(draft.appointmentId)
  ) {
    return;
  }
  const payload: CassaCheckoutDraftV1 = {
    v: 1,
    appointmentId: draft.appointmentId,
    salonId: draft.salonId,
    userId: draft.userId,
    updatedAt: draft.updatedAt ?? Date.now(),
    items: draft.items.map((it) => ({ ...it })),
    paymentMethod: draft.paymentMethod,
    globalDiscountEur: Math.max(0, Number(draft.globalDiscountEur) || 0),
    globalDiscountPct:
      draft.globalDiscountPct == null
        ? null
        : Math.min(100, Math.max(0, Number(draft.globalDiscountPct))),
  };
  try {
    storage.setItem(
      cassaCheckoutDraftKey({
        userId: draft.userId,
        salonId: draft.salonId,
        appointmentId: draft.appointmentId,
      }),
      JSON.stringify(payload),
    );
  } catch {
    // Quota / private mode: ignora, la bozza resta solo in memoria.
  }
}

export function clearCassaCheckoutDraft(
  parts: CassaDraftKeyParts,
  storage: Pick<Storage, "removeItem"> | null = typeof window !== "undefined"
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  if (!parts.userId || !isFiniteId(parts.salonId) || !isFiniteId(parts.appointmentId)) {
    return;
  }
  try {
    storage.removeItem(cassaCheckoutDraftKey(parts));
  } catch {
    // ignore
  }
}

/** Payload cloud (senza chiavi redundant: salon/appointment sono colonne). */
export type CassaCheckoutDraftCloudPayload = {
  v: 1;
  items: CassaDraftLine[];
  paymentMethod: CassaDraftPaymentMethod;
  globalDiscountEur: number;
  globalDiscountPct: number | null;
};

export type CassaDraftSaveStatus = "idle" | "saving" | "saved" | "error" | "conflict";

export function normalizeCassaDraftCloudPayload(
  raw: unknown,
): CassaCheckoutDraftCloudPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.v !== 1) return null;
  if (!Array.isArray(o.items)) return null;
  const items = o.items
    .map(normalizeLine)
    .filter((x): x is CassaDraftLine => x != null);
  const paymentMethod =
    o.paymentMethod === "card" || o.paymentMethod === "cash"
      ? o.paymentMethod
      : "cash";
  const globalDiscountEur = Math.max(0, Number(o.globalDiscountEur) || 0);
  const pctRaw = o.globalDiscountPct;
  const globalDiscountPct =
    pctRaw == null || pctRaw === ("" as unknown)
      ? null
      : Number.isFinite(Number(pctRaw))
        ? Math.min(100, Math.max(0, Number(pctRaw)))
        : null;
  return {
    v: 1,
    items,
    paymentMethod,
    globalDiscountEur,
    globalDiscountPct,
  };
}

export function toCassaDraftCloudPayload(args: {
  items: CassaDraftLine[];
  paymentMethod: CassaDraftPaymentMethod;
  globalDiscountEur: number;
  globalDiscountPct: number | null;
}): CassaCheckoutDraftCloudPayload {
  return {
    v: 1,
    items: args.items.map((it) => ({ ...it })),
    paymentMethod: args.paymentMethod === "card" ? "card" : "cash",
    globalDiscountEur: Math.max(0, Number(args.globalDiscountEur) || 0),
    globalDiscountPct:
      args.globalDiscountPct == null
        ? null
        : Math.min(100, Math.max(0, Number(args.globalDiscountPct))),
  };
}

export function cloudPayloadToLocalDraft(
  payload: CassaCheckoutDraftCloudPayload,
  parts: CassaDraftKeyParts,
  updatedAtMs?: number,
): CassaCheckoutDraftV1 {
  return {
    v: 1,
    appointmentId: parts.appointmentId,
    salonId: parts.salonId,
    userId: parts.userId,
    updatedAt: updatedAtMs ?? Date.now(),
    items: payload.items.map((it) => ({ ...it })),
    paymentMethod: payload.paymentMethod,
    globalDiscountEur: payload.globalDiscountEur,
    globalDiscountPct: payload.globalDiscountPct,
  };
}

/**
 * Cerca bozza locale per salone+appuntamento (anche se salvata da altro userId sulla stessa macchina).
 */
export function findLocalCassaCheckoutDraftForAppointment(
  salonId: number,
  appointmentId: number,
  preferredUserId: string,
  storage: Pick<Storage, "getItem" | "key" | "length"> | null = typeof window !==
  "undefined"
    ? window.localStorage
    : null,
): CassaCheckoutDraftV1 | null {
  if (!storage || !isFiniteId(salonId) || !isFiniteId(appointmentId)) return null;
  const preferred = preferredUserId
    ? readCassaCheckoutDraft(
        { userId: preferredUserId, salonId, appointmentId },
        storage,
      )
    : null;
  if (preferred) return preferred;

  const suffix = `:${salonId}:${appointmentId}`;
  const prefix = STORAGE_PREFIX;
  try {
    const len = storage.length;
    for (let i = 0; i < len; i++) {
      const key = storage.key(i);
      if (!key || !key.startsWith(prefix) || !key.endsWith(suffix)) continue;
      const raw = storage.getItem(key);
      if (!raw) continue;
      try {
        const data = JSON.parse(raw) as Partial<CassaCheckoutDraftV1>;
        if (data?.v !== 1) continue;
        if (Number(data.salonId) !== salonId) continue;
        if (Number(data.appointmentId) !== appointmentId) continue;
        if (!Array.isArray(data.items)) continue;
        const items = data.items
          .map(normalizeLine)
          .filter((x): x is CassaDraftLine => x != null);
        return {
          v: 1,
          appointmentId,
          salonId,
          userId: String(data.userId ?? preferredUserId ?? ""),
          updatedAt: Number(data.updatedAt) || Date.now(),
          items,
          paymentMethod:
            data.paymentMethod === "card" || data.paymentMethod === "cash"
              ? data.paymentMethod
              : "cash",
          globalDiscountEur: Math.max(0, Number(data.globalDiscountEur) || 0),
          globalDiscountPct:
            data.globalDiscountPct == null
              ? null
              : Number.isFinite(Number(data.globalDiscountPct))
                ? Math.min(100, Math.max(0, Number(data.globalDiscountPct)))
                : null,
        };
      } catch {
        // skip bad key
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Seed riga servizio da appointment_services (id = catalog service_id). */
export type CassaAppointmentServiceSeed = {
  service_id: number;
  name: string;
  unitPrice: number;
  listPrice: number;
  staffId: number | null;
  accentHex?: string;
};

/**
 * Unisce bozza Cassa con i servizi attuali dell'appuntamento.
 * - conserva edits reception (prezzo/staff/qty) e prodotti/sconti della bozza
 * - aggiunge servizi Agenda assenti dalla bozza (es. Colore aggiunto in Agenda)
 * - servizi in bozza ma tolti da Agenda NON entrano nel carrello/totale:
 *   restano in `orphanDraftServices` finché la reception non li ripristina esplicitamente
 */
export function mergeCassaDraftWithAppointmentServices(args: {
  draftItems: CassaDraftLine[];
  appointmentServices: CassaAppointmentServiceSeed[];
}): {
  items: CassaDraftLine[];
  addedServiceIds: number[];
  addedServiceNames: string[];
  orphanDraftServices: CassaDraftLine[];
  orphanDraftServiceIds: number[];
  orphanDraftServiceNames: string[];
} {
  const draftProducts = args.draftItems.filter((it) => it.kind === "product");
  const draftServices = args.draftItems.filter((it) => it.kind === "service");

  const queueByServiceId = new Map<number, CassaDraftLine[]>();
  for (const line of draftServices) {
    const q = queueByServiceId.get(line.id) ?? [];
    q.push(line);
    queueByServiceId.set(line.id, q);
  }

  const mergedServices: CassaDraftLine[] = [];
  const addedServiceIds: number[] = [];
  const addedServiceNames: string[] = [];

  for (const seed of args.appointmentServices) {
    const sid = Number(seed.service_id);
    if (!isFiniteId(sid)) continue;
    const q = queueByServiceId.get(sid) ?? [];
    const fromDraft = q.shift();
    if (fromDraft) {
      mergedServices.push(fromDraft);
      continue;
    }
    addedServiceIds.push(sid);
    addedServiceNames.push(String(seed.name || "Servizio"));
    mergedServices.push({
      kind: "service",
      id: sid,
      name: String(seed.name || "Servizio"),
      unitPrice: Math.max(0, Number(seed.unitPrice) || 0),
      listPrice: Math.max(0, Number(seed.listPrice) || 0),
      qty: 1,
      staffId: seed.staffId,
      ...(seed.accentHex ? { accentHex: seed.accentHex } : {}),
    });
  }

  const orphanDraftServices: CassaDraftLine[] = [];
  for (const q of queueByServiceId.values()) {
    for (const left of q) orphanDraftServices.push(left);
  }

  return {
    // Orfani esclusi dal totale finché non ripristinati esplicitamente.
    items: [...mergedServices, ...draftProducts],
    addedServiceIds,
    addedServiceNames,
    orphanDraftServices,
    orphanDraftServiceIds: orphanDraftServices.map((s) => s.id),
    orphanDraftServiceNames: orphanDraftServices.map((s) => s.name),
  };
}
