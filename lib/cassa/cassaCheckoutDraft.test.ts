import { describe, expect, it } from "vitest";
import {
  cassaCheckoutDraftKey,
  clearCassaCheckoutDraft,
  findLocalCassaCheckoutDraftForAppointment,
  mergeCassaDraftWithAppointmentServices,
  normalizeCassaDraftCloudPayload,
  parseCassaCheckoutDraft,
  readCassaCheckoutDraft,
  writeCassaCheckoutDraft,
} from "@/lib/cassa/cassaCheckoutDraft";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

const parts = {
  userId: "user-a",
  salonId: 1,
  appointmentId: 99,
};

describe("cassaCheckoutDraft", () => {
  it("isola la chiave per utente/sede/appuntamento", () => {
    expect(cassaCheckoutDraftKey(parts)).toBe("sm_cassa_draft:v1:user-a:1:99");
    expect(
      cassaCheckoutDraftKey({ ...parts, appointmentId: 100 }),
    ).not.toBe(cassaCheckoutDraftKey(parts));
  });

  it("scrive e rilegge items, prezzi, staff e sconto", () => {
    const storage = memoryStorage();
    writeCassaCheckoutDraft(
      {
        ...parts,
        items: [
          {
            kind: "product",
            id: 7,
            name: "Shampoo",
            unitPrice: 12.5,
            listPrice: 15,
            qty: 2,
            staffId: null,
          },
          {
            kind: "service",
            id: 3,
            name: "Taglio",
            unitPrice: 40,
            listPrice: 45,
            qty: 1,
            staffId: 201,
            accentHex: "#abc",
          },
        ],
        paymentMethod: "card",
        globalDiscountEur: 5,
        globalDiscountPct: 10,
      },
      storage,
    );
    const draft = readCassaCheckoutDraft(parts, storage);
    expect(draft?.items).toHaveLength(2);
    expect(draft?.items[0]).toMatchObject({
      kind: "product",
      id: 7,
      unitPrice: 12.5,
      qty: 2,
    });
    expect(draft?.items[1]?.staffId).toBe(201);
    expect(draft?.paymentMethod).toBe("card");
    expect(draft?.globalDiscountEur).toBe(5);
    expect(draft?.globalDiscountPct).toBe(10);
  });

  it("rifiuta bozze di altro utente/sede/appuntamento", () => {
    const raw = JSON.stringify({
      v: 1,
      userId: "user-a",
      salonId: 1,
      appointmentId: 99,
      items: [],
      paymentMethod: "cash",
      globalDiscountEur: 0,
      globalDiscountPct: null,
      updatedAt: 1,
    });
    expect(
      parseCassaCheckoutDraft(raw, { ...parts, userId: "other" }),
    ).toBeNull();
    expect(
      parseCassaCheckoutDraft(raw, { ...parts, salonId: 2 }),
    ).toBeNull();
  });

  it("elimina la bozza", () => {
    const storage = memoryStorage();
    writeCassaCheckoutDraft(
      {
        ...parts,
        items: [],
        paymentMethod: "cash",
        globalDiscountEur: 0,
        globalDiscountPct: null,
      },
      storage,
    );
    clearCassaCheckoutDraft(parts, storage);
    expect(readCassaCheckoutDraft(parts, storage)).toBeNull();
  });

  it("merge: aggiunge Colore da Agenda e conserva prezzo/staff bozza + prodotto", () => {
    const merged = mergeCassaDraftWithAppointmentServices({
      draftItems: [
        {
          kind: "service",
          id: 10,
          name: "Piega",
          unitPrice: 22,
          listPrice: 25,
          qty: 1,
          staffId: 201,
        },
        {
          kind: "product",
          id: 7,
          name: "Shampoo",
          unitPrice: 12,
          listPrice: 15,
          qty: 1,
          staffId: null,
        },
      ],
      appointmentServices: [
        {
          service_id: 10,
          name: "Piega",
          unitPrice: 25,
          listPrice: 25,
          staffId: 999,
        },
        {
          service_id: 20,
          name: "Colore",
          unitPrice: 55,
          listPrice: 55,
          staffId: 201,
        },
      ],
    });
    expect(merged.addedServiceIds).toEqual([20]);
    expect(merged.addedServiceNames).toEqual(["Colore"]);
    expect(merged.orphanDraftServiceIds).toEqual([]);
    expect(merged.items).toHaveLength(3);
    expect(merged.items[0]).toMatchObject({
      kind: "service",
      id: 10,
      unitPrice: 22,
      staffId: 201,
    });
    expect(merged.items[1]).toMatchObject({
      kind: "service",
      id: 20,
      name: "Colore",
      unitPrice: 55,
    });
    expect(merged.items[2]).toMatchObject({ kind: "product", id: 7 });
  });

  it("normalizza payload cloud e recupera bozza locale per salone+appuntamento", () => {
    const storage = memoryStorage() as Storage & {
      key: (i: number) => string | null;
      length: number;
    };
    const keys: string[] = [];
    const origSet = storage.setItem.bind(storage);
    storage.setItem = (k: string, v: string) => {
      if (!keys.includes(k)) keys.push(k);
      origSet(k, v);
    };
    Object.defineProperty(storage, "length", {
      get: () => keys.length,
    });
    storage.key = (i: number) => keys[i] ?? null;

    writeCassaCheckoutDraft(
      {
        userId: "other-user",
        salonId: 1,
        appointmentId: 99,
        items: [
          {
            kind: "product",
            id: 7,
            name: "Shampoo",
            unitPrice: 12,
            listPrice: 15,
            qty: 1,
            staffId: null,
          },
        ],
        paymentMethod: "card",
        globalDiscountEur: 2,
        globalDiscountPct: null,
      },
      storage,
    );
    const found = findLocalCassaCheckoutDraftForAppointment(
      1,
      99,
      "user-a",
      storage,
    );
    expect(found?.items[0]?.id).toBe(7);
    expect(found?.paymentMethod).toBe("card");

    const cloud = normalizeCassaDraftCloudPayload({
      v: 1,
      items: found?.items,
      paymentMethod: "cash",
      globalDiscountEur: 1,
      globalDiscountPct: 5,
    });
    expect(cloud?.globalDiscountPct).toBe(5);
    expect(cloud?.items).toHaveLength(1);
  });

  it("merge: servizio rimosso da Agenda resta orfano fuori dal totale", () => {
    const merged = mergeCassaDraftWithAppointmentServices({
      draftItems: [
        {
          kind: "service",
          id: 10,
          name: "Piega",
          unitPrice: 22,
          listPrice: 25,
          qty: 1,
          staffId: 201,
        },
        {
          kind: "service",
          id: 20,
          name: "Colore",
          unitPrice: 50,
          listPrice: 55,
          qty: 1,
          staffId: 201,
        },
        {
          kind: "product",
          id: 7,
          name: "Shampoo",
          unitPrice: 12,
          listPrice: 15,
          qty: 1,
          staffId: null,
        },
      ],
      appointmentServices: [
        {
          service_id: 10,
          name: "Piega",
          unitPrice: 25,
          listPrice: 25,
          staffId: 201,
        },
      ],
      agendaLinkedServiceIds: [10, 20],
    });
    expect(merged.orphanDraftServiceIds).toEqual([20]);
    expect(merged.orphanDraftServices[0]?.unitPrice).toBe(50);
    expect(merged.cassaExtraServices).toHaveLength(0);
    expect(merged.confirmationReason).toBe("agenda_removed");
    // Colore non entra negli items (niente totale senza scelta esplicita).
    expect(merged.items.map((i) => `${i.kind}:${i.id}`)).toEqual([
      "service:10",
      "product:7",
    ]);
    expect(merged.items[0]?.unitPrice).toBe(22);
    expect(merged.nextAgendaLinkedServiceIds).toEqual([10]);
  });

  it("merge: servizio aggiunto solo in Cassa resta nel totale", () => {
    const merged = mergeCassaDraftWithAppointmentServices({
      draftItems: [
        {
          kind: "service",
          id: 10,
          name: "Piega",
          unitPrice: 25,
          listPrice: 25,
          qty: 1,
          staffId: 73,
        },
        {
          kind: "service",
          id: 62,
          name: "Shampoo-Conditioner",
          unitPrice: 5,
          listPrice: 5,
          qty: 1,
          staffId: 73,
        },
      ],
      appointmentServices: [
        {
          service_id: 10,
          name: "Piega",
          unitPrice: 25,
          listPrice: 25,
          staffId: 73,
        },
      ],
      agendaLinkedServiceIds: [10],
    });
    expect(merged.orphanDraftServiceIds).toEqual([]);
    expect(merged.cassaExtraServices.map((s) => s.id)).toEqual([62]);
    expect(merged.items.map((i) => `${i.kind}:${i.id}`)).toEqual([
      "service:10",
      "service:62",
    ]);
  });

  it("merge: bozza legacy senza snapshot conserva la riga ma chiede conferma", () => {
    const merged = mergeCassaDraftWithAppointmentServices({
      draftItems: [
        {
          kind: "service",
          id: 10,
          name: "Piega",
          unitPrice: 25,
          listPrice: 25,
          qty: 1,
          staffId: 73,
        },
        {
          kind: "service",
          id: 62,
          name: "Shampoo-Conditioner",
          unitPrice: 5,
          listPrice: 5,
          qty: 1,
          staffId: 73,
        },
      ],
      appointmentServices: [
        {
          service_id: 10,
          name: "Piega",
          unitPrice: 25,
          listPrice: 25,
          staffId: 73,
        },
      ],
    });
    // Senza snapshot non distinguiamo: fuori totale fino a conferma, non perso.
    expect(merged.confirmationReason).toBe("legacy_ambiguous");
    expect(merged.orphanDraftServiceIds).toEqual([62]);
    expect(merged.items.map((i) => i.id)).toEqual([10]);
    expect(merged.cassaExtraServices).toHaveLength(0);
  });
});
