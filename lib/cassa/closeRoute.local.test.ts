import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const LOCAL_SUPABASE_URL = "http://127.0.0.1:54321";
const LOCAL_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const LOCAL_SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const DB_CONTAINER = "supabase_db_scaramuzzo-manager";

process.env.NEXT_PUBLIC_SUPABASE_URL = LOCAL_SUPABASE_URL;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = LOCAL_ANON_KEY;
process.env.SUPABASE_SERVICE_ROLE_KEY = LOCAL_SERVICE_ROLE_KEY;

vi.mock("@/lib/supabaseServer", () => ({
  createServerSupabase: vi.fn(),
}));

vi.mock("@/lib/getUserAccess", () => ({
  getUserAccess: vi.fn(),
}));

vi.mock("@/lib/printBridgeHealth", () => ({
  checkPrintBridgeReachable: vi.fn(async () => ({
    ok: false,
    error: "test print bridge offline",
  })),
}));

type SeedIds = {
  salonId: number;
  staffId: number;
  staffIdB: number;
  serviceId: number;
  serviceIdB: number;
  productId: number;
  customerId: string;
  userId: string;
  appointmentId: number;
};

function q(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", DB_CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A"],
    { input: sql, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
  )
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function sql(value: string): string {
  return value.replace(/'/g, "''");
}

async function assertLocalSupabaseReady(): Promise<void> {
  if (process.env.NEXT_PUBLIC_SUPABASE_URL !== LOCAL_SUPABASE_URL) {
    throw new Error("Local fixture requires NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321");
  }
  if (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY !== LOCAL_ANON_KEY) {
    throw new Error("Local fixture requires the demo anon key");
  }
  if (process.env.SUPABASE_SERVICE_ROLE_KEY !== LOCAL_SERVICE_ROLE_KEY) {
    throw new Error("Local fixture requires the demo service_role key");
  }

  let reachable = false;
  try {
    const res = await fetch(`${LOCAL_SUPABASE_URL}/rest/v1/`, {
      headers: {
        apikey: LOCAL_ANON_KEY,
        Authorization: `Bearer ${LOCAL_ANON_KEY}`,
      },
    });
    reachable = res.ok || res.status === 200 || res.status === 404;
  } catch {
    reachable = false;
  }
  if (!reachable) {
    throw new Error("Local Supabase at http://127.0.0.1:54321 is not reachable; aborting before requests");
  }

  try {
    execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", DB_CONTAINER], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error(`Local DB container ${DB_CONTAINER} is not running; aborting before requests`);
  }
}

function cleanup(ids: SeedIds) {
  q(`
    DELETE FROM public.fiscal_print_jobs WHERE salon_id = ${ids.salonId};
    DELETE FROM public.stock_movements WHERE sale_id IN (
      SELECT id FROM public.sales WHERE salon_id = ${ids.salonId}
    );
    DELETE FROM public.sale_items WHERE sale_id IN (
      SELECT id FROM public.sales WHERE salon_id = ${ids.salonId}
    );
    DELETE FROM public.appointment_services WHERE appointment_id = ${ids.appointmentId};
    DELETE FROM public.appointments WHERE id = ${ids.appointmentId};
    DELETE FROM public.sales WHERE salon_id = ${ids.salonId};
    DELETE FROM public.product_stock WHERE salon_id = ${ids.salonId} AND product_id = ${ids.productId};
    DELETE FROM public.cash_sessions WHERE salon_id = ${ids.salonId};
    DELETE FROM public.fiscal_profiles WHERE salon_id = ${ids.salonId};
    DELETE FROM public.service_prices WHERE salon_id = ${ids.salonId}
      AND service_id IN (${ids.serviceId}, ${ids.serviceIdB});
    DELETE FROM public.products WHERE id = ${ids.productId};
    DELETE FROM public.services WHERE id IN (${ids.serviceId}, ${ids.serviceIdB});
    DELETE FROM public.staff_salons WHERE staff_id IN (${ids.staffId}, ${ids.staffIdB});
    DELETE FROM public.staff WHERE id IN (${ids.staffId}, ${ids.staffIdB});
    DELETE FROM public.customers WHERE id = '${ids.customerId}';
    DELETE FROM auth.users WHERE id = '${ids.userId}';
    DELETE FROM public.salons WHERE id = ${ids.salonId};
  `);
}

function seed(ids: SeedIds) {
  cleanup(ids);
  q(`
    INSERT INTO auth.users (
      instance_id, id, aud, role, email, encrypted_password,
      email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    ) VALUES (
      '00000000-0000-0000-0000-000000000000',
      '${ids.userId}',
      'authenticated',
      'authenticated',
      'close-route-${ids.salonId}@test.invalid',
      crypt('password', gen_salt('bf')),
      now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{}'::jsonb,
      now(),
      now()
    );

    INSERT INTO public.salons (id, name)
    VALUES (${ids.salonId}, 'Close Route ${ids.salonId}');

    INSERT INTO public.customers (
      id, first_name, last_name, phone, customer_code, marketing_whatsapp_opt_in
    ) VALUES (
      '${ids.customerId}', 'Close', 'Route', '39${ids.salonId}', 'CLOSE-${ids.salonId}', false
    );

    INSERT INTO public.staff (
      id, salon_id, name, role, active, staff_code, mobile_enabled
    ) VALUES
      (${ids.staffId}, ${ids.salonId}, 'Close Route Staff A', 'stylist', true, 'CLOSE-A-${ids.salonId}', false),
      (${ids.staffIdB}, ${ids.salonId}, 'Close Route Staff B', 'stylist', true, 'CLOSE-B-${ids.salonId}', false);

    INSERT INTO public.staff_salons (staff_id, salon_id)
    VALUES
      (${ids.staffId}, ${ids.salonId}),
      (${ids.staffIdB}, ${ids.salonId});

    INSERT INTO public.services (
      id, name, price, duration, active, duration_active, duration_processing,
      need_processing, vat_rate, is_active, visible_in_agenda, visible_in_cash, visible_in_customer_app
    ) VALUES
      (${ids.serviceId}, 'Erbe Botaniche', 80, 30, true, 30, 0, false, 22, true, true, true, false),
      (${ids.serviceIdB}, 'Piega', 30, 30, true, 30, 0, false, 22, true, true, true, false);

    INSERT INTO public.service_prices (salon_id, service_id, price)
    VALUES
      (${ids.salonId}, ${ids.serviceId}, 80),
      (${ids.salonId}, ${ids.serviceIdB}, 30);

    INSERT INTO public.products (
      id, name, unit, price, active, vat_rate
    ) VALUES (
      ${ids.productId}, 'Close Product', 'pz', 30, true, 22
    );

    INSERT INTO public.product_stock (product_id, salon_id, quantity)
    VALUES (${ids.productId}, ${ids.salonId}, 10);

    INSERT INTO public.cash_sessions (
      salon_id, session_date, opening_cash, status, printer_enabled
    ) VALUES (
      ${ids.salonId}, CURRENT_DATE, 0, 'open', true
    );

    INSERT INTO public.fiscal_profiles (
      salon_id, legal_name, vat_number, printer_model, printer_serial, valid_from, is_active
    ) VALUES (
      ${ids.salonId},
      'Close Route Test',
      'IT00000000000',
      'EPSON FP81',
      'TEST-${ids.salonId}',
      CURRENT_DATE - 1,
      true
    );

    INSERT INTO public.appointments (
      id, salon_id, customer_id, staff_id, start_time, end_time, status, source
    ) VALUES (
      ${ids.appointmentId},
      ${ids.salonId},
      '${ids.customerId}',
      ${ids.staffId},
      '2026-12-02 10:00:00',
      '2026-12-02 10:30:00',
      'in_sala',
      'booking'
    );

    INSERT INTO public.appointment_services (
      appointment_id, service_id, staff_id, start_time, duration_minutes, price, vat_rate,
      duration_active, duration_processing, need_processing
    ) VALUES
      (
        ${ids.appointmentId},
        ${ids.serviceId},
        ${ids.staffId},
        '2026-12-02 10:00:00',
        30,
        80,
        22,
        30,
        0,
        false
      ),
      (
        ${ids.appointmentId},
        ${ids.serviceIdB},
        ${ids.staffIdB},
        '2026-12-02 10:30:00',
        30,
        30,
        22,
        30,
        0,
        false
      );
  `);
}

async function postClose(body: Record<string, unknown>, headers?: HeadersInit) {
  const { POST } = await import("@/app/api/cassa/close/route");
  const req = new Request("http://localhost/api/cassa/close", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(headers ?? {}),
    },
    body: JSON.stringify(body),
  });
  const res = await POST(req);
  const json = await res.json();
  return { status: res.status, json };
}

describe("POST /api/cassa/close local idempotency", () => {
  const base = Math.floor(Date.now() % 1_000_000);
  const ids: SeedIds = {
    salonId: 840000 + base,
    staffId: 850000 + base,
    staffIdB: 851000 + base,
    serviceId: 860000 + base,
    serviceIdB: 861000 + base,
    productId: 870000 + base,
    customerId: randomUUID(),
    userId: randomUUID(),
    appointmentId: 880000 + base,
  };

  beforeAll(async () => {
    await assertLocalSupabaseReady();
    seed(ids);
  });

  beforeEach(async () => {
    await assertLocalSupabaseReady();
    seed(ids);
    const { createServerSupabase } = await import("@/lib/supabaseServer");
    const { getUserAccess } = await import("@/lib/getUserAccess");
    vi.mocked(createServerSupabase).mockResolvedValue({
      auth: {
        getUser: vi.fn(async () => ({
          data: { user: { id: ids.userId, email: "close-route@test.invalid" } },
          error: null,
        })),
      },
    } as never);
    vi.mocked(getUserAccess).mockResolvedValue({
      role: "coordinator",
      allowedSalonIds: [ids.salonId],
      allowedSalons: [{ id: ids.salonId, name: `Close Route ${ids.salonId}` }],
      defaultSalonId: ids.salonId,
      staffId: ids.staffId,
      staffSalonId: ids.salonId,
    });
  });

  afterAll(() => {
    cleanup(ids);
  });

  it("riusa close_sale_atomic per richieste concorrenti con la stessa chiave e lascia verdi chiavi diverse e appuntamenti", async () => {
    const walkInBody = {
      salon_id: ids.salonId,
      payment_method: "card" as const,
      lines: [{ kind: "product" as const, id: ids.productId, qty: 1 }],
    };

    const noKey = await postClose(walkInBody);
    expect(noKey.status).toBe(400);
    expect(noKey.json).toEqual({
      error: "idempotency_key richiesta per vendite senza appuntamento",
    });
    expect(
      q(`
        SELECT
          (SELECT count(*)::text FROM public.sales WHERE salon_id = ${ids.salonId}) || ',' ||
          (SELECT count(*)::text FROM public.stock_movements sm
             JOIN public.sales s ON s.id = sm.sale_id
            WHERE s.salon_id = ${ids.salonId}) || ',' ||
          (SELECT count(*)::text FROM public.fiscal_print_jobs WHERE salon_id = ${ids.salonId});
      `),
    ).toBe("0,0,0");

    const sameKey = `walkin:${ids.salonId}:same-key`;
    const [first, second] = await Promise.all([
      postClose({ ...walkInBody, idempotency_key: sameKey }),
      postClose({ ...walkInBody, idempotency_key: sameKey }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 200]);
    const sameKeySaleIds = [Number(first.json.sale_id), Number(second.json.sale_id)];
    expect(new Set(sameKeySaleIds).size).toBe(1);
    expect([first.json.idempotent_replay === true, second.json.idempotent_replay === true]).toContain(true);
    expect(
      q(`
        SELECT
          (SELECT count(*)::text FROM public.sales WHERE salon_id = ${ids.salonId} AND idempotency_key = '${sameKey}') || ',' ||
          (SELECT count(*)::text FROM public.sale_items si
             JOIN public.sales s ON s.id = si.sale_id
            WHERE s.salon_id = ${ids.salonId} AND s.idempotency_key = '${sameKey}') || ',' ||
          (SELECT count(*)::text FROM public.stock_movements sm
             JOIN public.sales s ON s.id = sm.sale_id
            WHERE s.salon_id = ${ids.salonId} AND s.idempotency_key = '${sameKey}') || ',' ||
          (SELECT count(*)::text FROM public.fiscal_print_jobs j
             JOIN public.sales s ON s.id = j.sale_id
            WHERE s.salon_id = ${ids.salonId} AND s.idempotency_key = '${sameKey}');
      `),
    ).toBe("1,1,1,1");

    const distinctKeyA = `walkin:${ids.salonId}:distinct-a`;
    const distinctKeyB = `walkin:${ids.salonId}:distinct-b`;
    const distinctA = await postClose({ ...walkInBody, idempotency_key: distinctKeyA });
    const distinctB = await postClose({ ...walkInBody, idempotency_key: distinctKeyB });
    expect(distinctA.status).toBe(200);
    expect(distinctB.status).toBe(200);
    expect(Number(distinctA.json.sale_id)).not.toBe(Number(distinctB.json.sale_id));
    expect(
      q(`
        SELECT count(*)::text
        FROM public.sales
        WHERE salon_id = ${ids.salonId}
          AND payment_method = 'card'
          AND total_amount = 30
          AND idempotency_key IN ('${distinctKeyA}', '${distinctKeyB}');
      `),
    ).toBe("2");

    const appointmentFirst = await postClose({
      appointment_id: ids.appointmentId,
      payment_method: "cash",
      lines: [
        {
          kind: "service",
          id: ids.serviceId,
          qty: 1,
          unit_price: 69,
          discount_eur: 10,
          staff_id: ids.staffId,
        },
        {
          kind: "service",
          id: ids.serviceIdB,
          qty: 1,
          unit_price: 30,
          discount_eur: 0,
          staff_id: ids.staffIdB,
        },
      ],
    });
    const appointmentSecond = await postClose({
      appointment_id: ids.appointmentId,
      payment_method: "cash",
      lines: [
        {
          kind: "service",
          id: ids.serviceId,
          qty: 1,
          unit_price: 69,
          discount_eur: 10,
          staff_id: ids.staffId,
        },
        {
          kind: "service",
          id: ids.serviceIdB,
          qty: 1,
          unit_price: 30,
          discount_eur: 0,
          staff_id: ids.staffIdB,
        },
      ],
    });
    expect(appointmentFirst.status).toBe(200);
    expect(appointmentSecond.status).toBe(200);
    expect(appointmentSecond.json.idempotent_replay).toBe(true);
    expect(Number(appointmentFirst.json.sale_id)).toBe(Number(appointmentSecond.json.sale_id));
    expect(
      q(`
        SELECT
          (SELECT count(*)::text FROM public.sales WHERE salon_id = ${ids.salonId} AND idempotency_key = 'appointment:${ids.appointmentId}') || ',' ||
          (SELECT count(*)::text FROM public.fiscal_print_jobs j
             JOIN public.sales s ON s.id = j.sale_id
            WHERE s.idempotency_key = 'appointment:${ids.appointmentId}') || ',' ||
          (SELECT coalesce(sale_id::text, '') FROM public.appointments WHERE id = ${ids.appointmentId});
      `),
    ).toBe(`1,1,${appointmentFirst.json.sale_id}`);

    // Persistenza: prezzo override, sconto €, due collaboratori, totale 59+30=89
    expect(
      q(`
        SELECT
          s.total_amount::text || '|' ||
          string_agg(
            si.service_id::text || ':' || si.staff_id::text || ':' || si.price::text || ':' || si.discount::text,
            ',' ORDER BY si.service_id
          )
        FROM public.sales s
        JOIN public.sale_items si ON si.sale_id = s.id
        WHERE s.id = ${Number(appointmentFirst.json.sale_id)}
        GROUP BY s.total_amount;
      `),
    ).toBe(
      `89.00|${ids.serviceId}:${ids.staffId}:69.00:10.00,${ids.serviceIdB}:${ids.staffIdB}:30.00:0.00`,
    );

    // Payload fiscale allineato agli importi vendita
    expect(
      q(`
        SELECT payload->>'total_amount'
        FROM public.fiscal_print_jobs
        WHERE sale_id = ${Number(appointmentFirst.json.sale_id)}
        LIMIT 1;
      `),
    ).toBe("89");
  });

  it("rifiuta collaboratore non autorizzato per la sede", async () => {
    const foreignSalon = ids.salonId + 9;
    const foreignStaff = ids.staffIdB + 777;
    q(`
      INSERT INTO public.salons (id, name)
      VALUES (${foreignSalon}, 'Foreign Salon ${foreignSalon}')
      ON CONFLICT (id) DO NOTHING;
      INSERT INTO public.staff (
        id, salon_id, name, role, active, staff_code, mobile_enabled
      ) VALUES (
        ${foreignStaff}, ${foreignSalon}, 'Foreign Staff', 'stylist', true, 'FOREIGN-${ids.salonId}', false
      )
      ON CONFLICT (id) DO NOTHING;
      INSERT INTO public.staff_salons (staff_id, salon_id)
      VALUES (${foreignStaff}, ${foreignSalon})
      ON CONFLICT DO NOTHING;
    `);
    try {
      const res = await postClose({
        appointment_id: ids.appointmentId,
        payment_method: "cash",
        lines: [
          {
            kind: "service",
            id: ids.serviceId,
            qty: 1,
            unit_price: 69,
            discount_eur: 10,
            staff_id: foreignStaff,
          },
        ],
      });
      expect(res.status).toBe(403);
      expect(String(res.json.error || "")).toMatch(/collaboratore/i);
    } finally {
      q(`
        DELETE FROM public.staff_salons WHERE staff_id = ${foreignStaff};
        DELETE FROM public.staff WHERE id = ${foreignStaff};
        DELETE FROM public.salons WHERE id = ${foreignSalon};
      `);
    }
  });
});
