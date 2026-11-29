import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import bcrypt from "bcryptjs";
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from "vitest";

const LOCAL_SUPABASE_URL = "http://127.0.0.1:54321";
const LOCAL_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const LOCAL_SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const DB_CONTAINER = "supabase_db_scaramuzzo-manager";
const MIGRATION =
  "supabase/migrations/20261129134500_mobile_login_rate_limit_store.sql";

process.env.NEXT_PUBLIC_SUPABASE_URL = LOCAL_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = LOCAL_SERVICE_ROLE_KEY;
process.env.MOBILE_JWT_SECRET = "test-mobile-jwt-secret-at-least-32-chars";

const compareBarrier = vi.hoisted(() => {
  let targetPin: string | null = null;
  let started = false;
  let release!: () => void;
  let releasePromise: Promise<void> | null = null;
  let startedResolve!: () => void;
  let startedPromise: Promise<void> | null = null;

  const reset = () => {
    targetPin = null;
    started = false;
    releasePromise = null;
    startedPromise = null;
  };

  return {
    arm(pin: string) {
      targetPin = pin;
      started = false;
      releasePromise = new Promise<void>((resolve) => {
        release = resolve;
      });
      startedPromise = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
    },
    async onCompare(plain: string) {
      if (!targetPin || plain !== targetPin || !releasePromise || !startedPromise) return;
      if (!started) {
        started = true;
        startedResolve();
      }
      await releasePromise;
    },
    async waitUntilHeld(timeoutMs: number) {
      if (!startedPromise) throw new Error("compare barrier not armed");
      await Promise.race([
        startedPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`compare barrier timeout after ${timeoutMs}ms`)), timeoutMs),
        ),
      ]);
    },
    release() {
      if (releasePromise) release();
      reset();
    },
    reset,
  };
});

vi.mock("bcryptjs", async () => {
  const actual = await vi.importActual<typeof import("bcryptjs")>("bcryptjs");
  const compare = async (plain: string, hash: string) => {
    await compareBarrier.onCompare(plain);
    return actual.compare(plain, hash);
  };
  return {
    ...actual,
    compare,
    default: {
      ...(actual.default ?? actual),
      compare,
    },
  };
});

type SeedIds = {
  salonId: number;
  staffId: number;
  rateKey: string;
  staffCode: string;
  correctPin: string;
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

function cleanup(ids: SeedIds) {
  q(`
    DELETE FROM public.mobile_login_rate_limits WHERE key = '${ids.rateKey}';
    DELETE FROM public.staff_salons WHERE staff_id = ${ids.staffId};
    DELETE FROM public.staff WHERE id = ${ids.staffId};
    DELETE FROM public.salons WHERE id = ${ids.salonId};
  `);
}

async function waitForQuery(expected: string, sql: string, timeoutMs: number): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (q(sql) === expected) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitForQuery timeout after ${timeoutMs}ms: expected ${expected}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function callLogin(code: string, pin: string, ip = "203.0.113.10") {
  const { POST } = await import("@/app/api/mobile/login/route");
  const req = new Request("http://localhost/api/mobile/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": ip,
    },
    body: JSON.stringify({ code, pin }),
  });
  const res = await POST(req);
  const json = await res.json();
  return { status: res.status, json, headers: res.headers };
}

describe("POST /api/mobile/login local rate limit", () => {
  const base = Math.floor(Date.now() % 1_000_000);
  const ids: SeedIds = {
    salonId: 810000 + base,
    staffId: 820000 + base,
    staffCode: `STF-${base}`,
    correctPin: "1234",
    rateKey: `203.0.113.10:stf-${base}`,
  };

  beforeAll(() => {
    q(readFileSync(MIGRATION, "utf8"));
    q(`NOTIFY pgrst, 'reload schema';`);
    execFileSync("sleep", ["1"]);
    cleanup(ids);
    const pinHash = bcrypt.hashSync(ids.correctPin, 4).replace(/'/g, "''");
    q(`
      INSERT INTO public.salons (id, name)
      VALUES (${ids.salonId}, 'Mobile Login RL ${ids.salonId}');

      INSERT INTO public.staff (
        id, salon_id, name, role, active, staff_code, mobile_enabled, mobile_pin_hash
      ) VALUES (
        ${ids.staffId},
        ${ids.salonId},
        'Mobile Login Rate Limit',
        'stylist',
        true,
        '${ids.staffCode}',
        true,
        '${pinHash}'
      );

      INSERT INTO public.staff_salons (staff_id, salon_id)
      VALUES (${ids.staffId}, ${ids.salonId});
    `);
    expect(
      q(`
        SELECT
          has_table_privilege('service_role', 'public.mobile_login_rate_limits', 'SELECT,INSERT,UPDATE,DELETE')::text || ',' ||
          has_table_privilege('anon', 'public.mobile_login_rate_limits', 'SELECT')::text || ',' ||
          has_function_privilege('service_role', 'public.reserve_mobile_login_rate_limit(text)', 'EXECUTE')::text || ',' ||
          has_function_privilege('anon', 'public.reserve_mobile_login_rate_limit(text)', 'EXECUTE')::text || ',' ||
          has_function_privilege('authenticated', 'public.finalize_mobile_login_rate_limit(text,uuid,boolean)', 'EXECUTE')::text;
      `),
    ).toBe("true,false,true,false,false");
  });

  afterAll(() => {
    cleanup(ids);
  });

  afterEach(() => {
    compareBarrier.release();
  });

  it("richieste simultanee sulla stessa chiave rispettano la soglia", async () => {
    q(`DELETE FROM public.mobile_login_rate_limits WHERE key = '${ids.rateKey}';`);

    const results = await Promise.all(
      Array.from({ length: 6 }, () => callLogin(ids.staffCode, "9999")),
    );
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    const blocked = results.find((r) => r.status === 429);
    expect(blocked?.json).toEqual({ error: "Troppi tentativi di accesso. Riprova più tardi." });
    expect(Number(blocked?.headers.get("Retry-After") ?? "0")).toBeGreaterThan(0);

    expect(
      q(`
        SELECT count(*)::text
        FROM public.mobile_login_rate_limits
        WHERE key = '${ids.rateKey}'
          AND status = 'failed'
          AND cleared_at IS NULL;
      `),
    ).toBe("5");
  });

  it("un successo azzera i fallimenti precedenti ma preserva i fallimenti concorrenti", async () => {
    q(`DELETE FROM public.mobile_login_rate_limits WHERE key = '${ids.rateKey}';`);

    expect((await callLogin(ids.staffCode, "9999")).status).toBe(401);
    expect((await callLogin(ids.staffCode, "9999")).status).toBe(401);

    compareBarrier.arm(ids.correctPin);
    let successPromise: Promise<Awaited<ReturnType<typeof callLogin>>> | null = null;
    try {
      successPromise = callLogin(ids.staffCode, ids.correctPin);
      await compareBarrier.waitUntilHeld(2_000);
      await waitForQuery(
        "1",
        `
          SELECT count(*)::text
          FROM public.mobile_login_rate_limits
          WHERE key = '${ids.rateKey}'
            AND status = 'pending';
        `,
        2_000,
      );

      const failure = await callLogin(ids.staffCode, "9999");
      expect(failure.status).toBe(401);
      expect(
        q(`
          SELECT count(*)::text
          FROM public.mobile_login_rate_limits
          WHERE key = '${ids.rateKey}'
            AND status = 'pending';
        `),
      ).toBe("1");
      expect(
        q(`
          SELECT count(*)::text
          FROM public.mobile_login_rate_limits
          WHERE key = '${ids.rateKey}'
            AND status = 'failed'
            AND cleared_at IS NULL;
        `),
      ).toBe("3");
      expect(
        q(`
          SELECT count(*)::text
          FROM public.mobile_login_rate_limits
          WHERE key = '${ids.rateKey}'
            AND status = 'failed'
            AND cleared_at IS NOT NULL;
        `),
      ).toBe("0");

      compareBarrier.release();
      const success = await successPromise;
      expect(success.status).toBe(200);
    } finally {
      compareBarrier.release();
      if (successPromise) {
        await successPromise.catch(() => undefined);
      }
    }

    expect(
      q(`
        SELECT count(*)::text
        FROM public.mobile_login_rate_limits
        WHERE key = '${ids.rateKey}'
          AND status = 'failed'
          AND cleared_at IS NULL;
      `),
    ).toBe("1");
    expect(
      q(`
        SELECT count(*)::text
        FROM public.mobile_login_rate_limits
        WHERE key = '${ids.rateKey}'
          AND status = 'failed'
          AND cleared_at IS NOT NULL;
      `),
    ).toBe("2");
  });

  it("store indisponibile: 503 prima della verifica credenziali", async () => {
    q(`DELETE FROM public.mobile_login_rate_limits WHERE key = '${ids.rateKey}';`);
    const beforeLoginAt = q(`
      SELECT coalesce(mobile_last_login_at::text, '')
      FROM public.staff
      WHERE id = ${ids.staffId};
    `);

    try {
      q(`
        REVOKE EXECUTE ON FUNCTION public.reserve_mobile_login_rate_limit(text) FROM service_role;
        REVOKE SELECT ON public.staff FROM service_role;
        NOTIFY pgrst, 'reload schema';
      `);
      execFileSync("sleep", ["1"]);

      const res = await callLogin(ids.staffCode, ids.correctPin);
      expect(res.status).toBe(503);
      expect(res.json).toEqual({ error: "Service unavailable" });
      expect(
        q(`
          SELECT coalesce(mobile_last_login_at::text, '')
          FROM public.staff
          WHERE id = ${ids.staffId};
        `),
      ).toBe(beforeLoginAt);
    } finally {
      q(`
        GRANT EXECUTE ON FUNCTION public.reserve_mobile_login_rate_limit(text) TO service_role;
        GRANT SELECT ON public.staff TO service_role;
        NOTIFY pgrst, 'reload schema';
      `);
      execFileSync("sleep", ["1"]);
    }
  });
});
