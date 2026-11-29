import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, beforeAll, afterAll, vi } from "vitest";

const LOCAL_SUPABASE_URL = "http://127.0.0.1:54321";
const LOCAL_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const LOCAL_SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const DB_CONTAINER = "supabase_db_scaramuzzo-manager";
const FIX_MIGRATION =
  "supabase/migrations/20261129153000_customer_booking_atomic_and_cancel_lock.sql";

process.env.NEXT_PUBLIC_SUPABASE_URL = LOCAL_SUPABASE_URL;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = LOCAL_ANON_KEY;
process.env.SUPABASE_SERVICE_ROLE_KEY = LOCAL_SERVICE_ROLE_KEY;

/** Unique per worker/process so parallel local-suite seeds cannot delete each other's fixtures. */
const customerContext = {
  authUserId: randomUUID(),
  customerId: randomUUID(),
};
const runToken = randomUUID().replace(/-/g, "").slice(0, 12);
const IDEMPOTENCY_KEY_SUCCESS = `customer-key-success-${runToken}`;
const IDEMPOTENCY_KEY_FINALIZE_FAIL = `customer-key-finalize-fail-${runToken}`;
const IDEMPOTENCY_KEY_FAIL = `customer-key-fail-${runToken}`;
const NOTES_SECOND_LINE_FAIL = `__customer_second_line_fail_${runToken}__`;

vi.mock("@/app/api/customer/v1/_lib/requireCustomerContext", async () => {
  const actual =
    await vi.importActual<typeof import("@/app/api/customer/v1/_lib/requireCustomerContext")>(
      "@/app/api/customer/v1/_lib/requireCustomerContext",
    );
  return {
    ...actual,
    requireCustomerContext: vi.fn(async () => ({ ...customerContext })),
  };
});

vi.mock("@/lib/agenda/assertStaffSchedule", async () => {
  const actual = await vi.importActual<typeof import("@/lib/agenda/assertStaffSchedule")>(
    "@/lib/agenda/assertStaffSchedule",
  );
  return {
    ...actual,
    assertStaffScheduledForStartTime: vi.fn(async () => undefined),
  };
});

type SeedIds = {
  salonId: number;
  staffId: number;
  shampooId: number;
  haircutId: number;
  piegaId: number;
  customerId: string;
  cancelBookingId: number;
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

function counts(ids: SeedIds) {
  const row = q(`
    SELECT
      (SELECT count(*)::text FROM public.appointments WHERE customer_id = '${ids.customerId}') || ',' ||
      (SELECT count(*)::text
         FROM public.appointment_services s
         JOIN public.appointments a ON a.id = s.appointment_id
        WHERE a.customer_id = '${ids.customerId}');
  `);
  const [appointments, services] = row.split(",");
  return { appointments: Number(appointments), services: Number(services) };
}

function residualCounts(ids: SeedIds, notes: string, startTime: string) {
  const row = q(`
    SELECT
      (SELECT count(*)::text
         FROM public.appointments
        WHERE customer_id = '${ids.customerId}'
          AND coalesce(notes, '') = '${sql(notes)}'
          AND start_time = '${startTime}'::timestamp) || ',' ||
      (SELECT count(*)::text
         FROM public.appointment_services s
         JOIN public.appointments a ON a.id = s.appointment_id
        WHERE a.customer_id = '${ids.customerId}'
          AND coalesce(a.notes, '') = '${sql(notes)}'
          AND a.start_time = '${startTime}'::timestamp);
  `);
  const [appointments, services] = row.split(",");
  return { appointments: Number(appointments), services: Number(services) };
}

function installSecondLineFailureTrigger(ids: SeedIds) {
  q(`
    CREATE OR REPLACE FUNCTION public.test_force_customer_booking_line_failure()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    DECLARE
      v_notes text;
    BEGIN
      SELECT a.notes INTO v_notes
      FROM public.appointments a
      WHERE a.id = NEW.appointment_id;

      IF v_notes = '${sql(NOTES_SECOND_LINE_FAIL)}'
         AND NEW.service_id = ${ids.haircutId} THEN
        RAISE EXCEPTION 'forced generic failure during second appointment_services insert';
      END IF;

      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS trg_test_force_customer_booking_line_failure
      ON public.appointment_services;

    CREATE TRIGGER trg_test_force_customer_booking_line_failure
    BEFORE INSERT ON public.appointment_services
    FOR EACH ROW
    EXECUTE FUNCTION public.test_force_customer_booking_line_failure();
  `);
}

function installIdempotencyFinalizeFailureTrigger() {
  q(`
    CREATE OR REPLACE FUNCTION public.test_force_customer_booking_finalize_failure()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF OLD.idempotency_key = '${sql(IDEMPOTENCY_KEY_FINALIZE_FAIL)}'
         AND OLD.status = 'processing'
         AND coalesce(OLD.response, '{}'::jsonb) = '{}'::jsonb
         AND NEW.status = 'success' THEN
        RAISE EXCEPTION 'forced finalize failure for customer booking idempotency';
      END IF;
      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS trg_test_force_customer_booking_finalize_failure
      ON public.customer_booking_idempotency_keys;

    CREATE TRIGGER trg_test_force_customer_booking_finalize_failure
    BEFORE UPDATE ON public.customer_booking_idempotency_keys
    FOR EACH ROW
    EXECUTE FUNCTION public.test_force_customer_booking_finalize_failure();
  `);
}

function cleanup(ids: SeedIds) {
  q(`
    DROP TRIGGER IF EXISTS trg_test_force_customer_booking_line_failure
      ON public.appointment_services;
    DROP FUNCTION IF EXISTS public.test_force_customer_booking_line_failure();
    DROP TRIGGER IF EXISTS trg_test_force_customer_booking_finalize_failure
      ON public.customer_booking_idempotency_keys;
    DROP FUNCTION IF EXISTS public.test_force_customer_booking_finalize_failure();

    DELETE FROM public.customer_booking_idempotency_keys
    WHERE customer_id = '${ids.customerId}'::uuid
       OR user_id = '${customerContext.authUserId}'::uuid;

    DELETE FROM public.appointment_services
    WHERE appointment_id IN (
      SELECT id FROM public.appointments
      WHERE customer_id = '${ids.customerId}'::uuid
         OR id = ${ids.cancelBookingId}
    );

    DELETE FROM public.appointments
    WHERE customer_id = '${ids.customerId}'::uuid
       OR id = ${ids.cancelBookingId};

    DELETE FROM public.staff_salons WHERE staff_id = ${ids.staffId};
    DELETE FROM public.staff WHERE id = ${ids.staffId};
    DELETE FROM public.service_prices
    WHERE salon_id = ${ids.salonId}
      AND service_id IN (${ids.shampooId}, ${ids.haircutId}, ${ids.piegaId});
    DELETE FROM public.services
    WHERE id IN (${ids.shampooId}, ${ids.haircutId}, ${ids.piegaId});
    DELETE FROM public.customers WHERE id = '${ids.customerId}'::uuid;
    DELETE FROM auth.users WHERE id = '${customerContext.authUserId}'::uuid;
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
      '${customerContext.authUserId}'::uuid,
      'authenticated',
      'authenticated',
      'customer-bookings-local@test.invalid',
      crypt('password', gen_salt('bf')),
      now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{}'::jsonb,
      now(),
      now()
    );

    INSERT INTO public.salons (id, name)
    VALUES (${ids.salonId}, 'Customer Route ${ids.salonId}')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.customers (
      id, first_name, last_name, phone, customer_code, marketing_whatsapp_opt_in
    ) VALUES (
      '${ids.customerId}'::uuid, 'Customer', 'Route', '39${ids.staffId}', 'CR-${ids.staffId}', false
    );

    INSERT INTO public.staff (
      id, salon_id, name, role, active, staff_code, mobile_enabled
    ) VALUES (
      ${ids.staffId}, ${ids.salonId}, 'Customer Route Staff', 'stylist', true, 'CR-STAFF-${ids.salonId}', false
    );

    INSERT INTO public.staff_salons (staff_id, salon_id)
    VALUES (${ids.staffId}, ${ids.salonId});

    INSERT INTO public.services (
      id, name, price, duration, active, duration_active, duration_processing,
      need_processing, vat_rate, is_active, visible_in_agenda, visible_in_cash, visible_in_customer_app
    ) VALUES
      (${ids.shampooId}, 'Shampoo', 8, 10, true, 10, 0, false, 22, true, false, true, false),
      (${ids.haircutId}, 'Taglio Donna', 30, 20, true, 20, 0, false, 22, true, true, true, true),
      (${ids.piegaId}, 'Piega', 18, 25, true, 25, 0, false, 22, true, true, true, true);

    INSERT INTO public.service_prices (salon_id, service_id, price)
    VALUES
      (${ids.salonId}, ${ids.shampooId}, 8),
      (${ids.salonId}, ${ids.haircutId}, 30),
      (${ids.salonId}, ${ids.piegaId}, 18);
  `);
  installSecondLineFailureTrigger(ids);
  installIdempotencyFinalizeFailureTrigger();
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

async function postBooking(body: Record<string, unknown>, idempotencyKey: string) {
  const { POST } = await import("@/app/api/customer/v1/bookings/route");
  const req = new Request("http://localhost/api/customer/v1/bookings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(body),
  });
  const res = await POST(req);
  const json = await res.json();
  return { status: res.status, json };
}

async function deleteBooking(bookingId: number) {
  const { DELETE } = await import("@/app/api/customer/v1/bookings/[bookingId]/route");
  const req = new Request(`http://localhost/api/customer/v1/bookings/${bookingId}`, {
    method: "DELETE",
  });
  const res = await DELETE(req, {
    params: Promise.resolve({ bookingId: String(bookingId) }),
  });
  const json = await res.json();
  return { status: res.status, json };
}

describe("customer bookings routes on local Supabase", () => {
  const base = Math.floor(Date.now() % 1_000_000);
  const ids: SeedIds = {
    // Salon 4: shared local fixture with catalog companions/prices; identity isolation is via UUID/phone/keys.
    salonId: 4,
    staffId: 920000 + base,
    shampooId: 930000 + base,
    haircutId: 940000 + base,
    piegaId: 950000 + base,
    customerId: customerContext.customerId,
    cancelBookingId: 960000 + base,
  };

  beforeAll(async () => {
    await assertLocalSupabaseReady();
    q(readFileSync(FIX_MIGRATION, "utf8"));
    seed(ids);
  });

  afterAll(() => {
    cleanup(ids);
  });

  it(
    "POST crea multiservizio, replay stessa key senza duplicati, rollbacka il fallimento della seconda riga; DELETE cliente rifiuta quando reception porta in_sala prima della RPC",
    async () => {
      await assertLocalSupabaseReady();

      const successBody = {
        salon_id: ids.salonId,
        service_ids: [ids.haircutId, ids.piegaId],
        staff_id: ids.staffId,
        start_time: "2099-12-01T10:00:00",
        notes: "customer-ok",
      };

      expect(counts(ids)).toEqual({ appointments: 0, services: 0 });

      const created = await postBooking(successBody, IDEMPOTENCY_KEY_SUCCESS);
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      expect(created.json.booking.id).toBeGreaterThan(0);
      expect(created.json.booking.source).toBe("customer_app");
      expect(created.json.booking.services).toHaveLength(3);
      expect(created.json.booking.services.map((svc: { service_id: number }) => svc.service_id)).toEqual([
        ids.shampooId,
        ids.haircutId,
        ids.piegaId,
      ]);
      const bookingId = Number(created.json.booking.id);
      expect(counts(ids)).toEqual({ appointments: 1, services: 3 });
      expect(
        q(`
          SELECT start_time::text || '|' || end_time::text || '|' || coalesce(source, '')
          FROM public.appointments
          WHERE id = ${bookingId};
        `),
      ).toBe("2099-12-01 10:00:00|2099-12-01 11:00:00|customer_app");

      const replay = await postBooking(successBody, IDEMPOTENCY_KEY_SUCCESS);
      expect(replay.status).toBe(201);
      expect(Number(replay.json.booking.id)).toBe(bookingId);
      expect(counts(ids)).toEqual({ appointments: 1, services: 3 });
      expect(
        q(`
          SELECT count(*)::text
          FROM public.customer_booking_idempotency_keys
          WHERE user_id = '${customerContext.authUserId}'::uuid
            AND idempotency_key = '${sql(IDEMPOTENCY_KEY_SUCCESS)}'
            AND status = 'success';
        `),
      ).toBe("1");

      const finalizeFail = await postBooking(
        {
          salon_id: ids.salonId,
          service_ids: [ids.haircutId, ids.piegaId],
          staff_id: ids.staffId,
          start_time: "2099-12-01T16:00:00",
          notes: "customer-finalize-fail",
        },
        IDEMPOTENCY_KEY_FINALIZE_FAIL,
      );
      expect(finalizeFail.status).toBe(201);
      const finalizeFailBookingId = Number(finalizeFail.json.booking.id);
      expect(finalizeFailBookingId).toBeGreaterThan(0);
      expect(
        q(`
          SELECT status || '|' || coalesce((response->'booking'->>'id'), '')
          FROM public.customer_booking_idempotency_keys
          WHERE idempotency_key = '${sql(IDEMPOTENCY_KEY_FINALIZE_FAIL)}';
        `),
      ).toBe(`processing|${finalizeFailBookingId}`);

      const replayAfterFinalizeFail = await postBooking(
        {
          salon_id: ids.salonId,
          service_ids: [ids.haircutId, ids.piegaId],
          staff_id: ids.staffId,
          start_time: "2099-12-01T16:00:00",
          notes: "customer-finalize-fail",
        },
        IDEMPOTENCY_KEY_FINALIZE_FAIL,
      );
      expect(replayAfterFinalizeFail.status).toBe(201);
      expect(Number(replayAfterFinalizeFail.json.booking.id)).toBe(finalizeFailBookingId);
      expect(
        q(`
          SELECT count(*)::text
          FROM public.appointments
          WHERE customer_id = '${ids.customerId}'::uuid
            AND id = ${finalizeFailBookingId};
        `),
      ).toBe("1");
      expect(
        q(`
          SELECT status
          FROM public.customer_booking_idempotency_keys
          WHERE idempotency_key = '${sql(IDEMPOTENCY_KEY_FINALIZE_FAIL)}';
        `),
      ).toBe("success");

      const beforeFailure = counts(ids);
      const failed = await postBooking(
        {
          salon_id: ids.salonId,
          service_ids: [ids.haircutId, ids.piegaId],
          staff_id: ids.staffId,
          start_time: "2099-12-01T14:00:00",
          notes: NOTES_SECOND_LINE_FAIL,
        },
        IDEMPOTENCY_KEY_FAIL,
      );
      expect(failed.status).toBe(500);
      expect(failed.json).toEqual({ error: "Errore server" });
      expect(counts(ids)).toEqual(beforeFailure);
      expect(
        residualCounts(ids, NOTES_SECOND_LINE_FAIL, "2099-12-01 14:00:00"),
      ).toEqual({ appointments: 0, services: 0 });

      q(`
        INSERT INTO public.appointments (
          id, salon_id, customer_id, staff_id, start_time, end_time, status, source, notes
        ) VALUES (
          ${ids.cancelBookingId},
          ${ids.salonId},
          '${ids.customerId}'::uuid,
          ${ids.staffId},
          '2099-12-02 10:00:00'::timestamp,
          '2099-12-02 10:55:00'::timestamp,
          'scheduled',
          'customer_app',
          'cancel-me'
        );
      `);

      const { supabaseAdmin } = await import("@/lib/supabaseAdmin");
      const originalRpc = supabaseAdmin.rpc.bind(supabaseAdmin);
      let reachedRpc!: () => void;
      let allowRpc!: () => void;
      const reachedRpcPromise = new Promise<void>((resolve) => {
        reachedRpc = resolve;
      });
      const allowRpcPromise = new Promise<void>((resolve) => {
        allowRpc = resolve;
      });

      supabaseAdmin.rpc = (async (...args: Parameters<typeof supabaseAdmin.rpc>) => {
        if (args[0] === "cancel_appointment_with_audit") {
          reachedRpc();
          await allowRpcPromise;
        }
        return originalRpc(...args);
      }) as unknown as typeof supabaseAdmin.rpc;

      try {
        const deletePromise = deleteBooking(ids.cancelBookingId);
        await reachedRpcPromise;
        q(`
          UPDATE public.appointments
          SET status = 'in_sala'
          WHERE id = ${ids.cancelBookingId};
        `);
        allowRpc();
        const cancelled = await deletePromise;
        expect(cancelled.status).toBe(409);
        expect(cancelled.json).toEqual({
          error: "Impossibile annullare: lo stato della prenotazione è cambiato.",
        });
        expect(
          q(`SELECT status FROM public.appointments WHERE id = ${ids.cancelBookingId};`),
        ).toBe("in_sala");
      } finally {
        supabaseAdmin.rpc = originalRpc;
      }
    },
    120_000,
  );
});
