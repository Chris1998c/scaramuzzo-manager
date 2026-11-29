import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STAFF_SLOT_CONFLICT_MESSAGE } from "@/lib/agenda/assertStaffSlotFree";

const ROOT = process.cwd();
const SETUP = "scripts/auth/create_appointment_with_services_atomic_setup.sql";
const MIGRATION =
  "supabase/migrations/20261129120000_create_appointment_with_services_atomic.sql";

function dockerPsql(container: string, sql: string): string {
  const raw = execFileSync(
    "docker",
    ["exec", "-i", container, "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A"],
    { input: sql, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
  );
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !/^(INSERT|UPDATE|DELETE|SELECT|CREATE|DROP|ALTER|BEGIN|COMMIT|ROLLBACK|REVOKE|GRANT|COMMENT)\b/i.test(
          l,
        ),
    )
    .join("\n")
    .trim();
}

function waitForPostgres(container: string): void {
  let lastError = "";
  for (let i = 0; i < 30; i++) {
    try {
      execFileSync(
        "docker",
        ["exec", "-i", container, "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A"],
        { input: "SELECT 1;", encoding: "utf8", maxBuffer: 1024 * 1024 },
      );
      return;
    } catch (e) {
      const err = e as { stderr?: string; stdout?: string; message?: string };
      lastError = `${err.stderr ?? ""}\n${err.stdout ?? ""}\n${err.message ?? ""}`.trim();
      execFileSync("sleep", ["1"]);
    }
  }

  const logs = execFileSync("docker", ["logs", container], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  throw new Error(`Postgres not reachable in container ${container}\n${lastError}\n${logs}`);
}

function counts(q: (sql: string) => string): { appointments: number; services: number } {
  const row = q(`
    SELECT
      (SELECT count(*)::text FROM public.appointments) || ',' ||
      (SELECT count(*)::text FROM public.appointment_services);
  `);
  const [a, s] = row.split(",");
  return { appointments: Number(a), services: Number(s) };
}

/** Mirrors POST /api/agenda/appointments catch mapping for conflict vs 500. */
function httpStatusForCreateError(message: string): 409 | 500 {
  if (message.includes(STAFF_SLOT_CONFLICT_MESSAGE)) return 409;
  return 500;
}

describe("create_appointment_with_services_atomic (isolated Postgres)", () => {
  it(
    "success persists header+lines; conflict after header rolls back (HTTP 409); forced fail rolls back (HTTP 500)",
    () => {
      const name = `appt-create-atomic-${Date.now()}`;
      try {
        execFileSync(
          "docker",
          [
            "run",
            "-d",
            "--name",
            name,
            "-e",
            "POSTGRES_PASSWORD=postgres",
            "postgres:16-alpine",
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let ready = false;
        for (let i = 0; i < 30; i++) {
          try {
            execFileSync("docker", ["exec", name, "pg_isready", "-U", "postgres"], {
              stdio: ["ignore", "pipe", "pipe"],
            });
            ready = true;
            break;
          } catch {
            execFileSync("sleep", ["1"]);
          }
        }
        expect(ready).toBe(true);
        waitForPostgres(name);

        const q = (sql: string) => dockerPsql(name, sql);
        q(readFileSync(join(ROOT, SETUP), "utf8"));
        q(readFileSync(join(ROOT, MIGRATION), "utf8"));

        const canExec = (role: string) =>
          q(`
            SELECT has_function_privilege(
              '${role}',
              'public.create_appointment_with_services_atomic(jsonb,jsonb)',
              'EXECUTE'
            )::text;
          `);
        expect(canExec("service_role")).toBe("true");
        expect(canExec("anon")).toBe("false");
        expect(canExec("authenticated")).toBe("false");
        expect(
          q(`
            SELECT prosecdef::text
            FROM pg_proc
            WHERE proname = 'create_appointment_with_services_atomic'
            LIMIT 1;
          `),
        ).toBe("false");
        expect(
          q(`
            SELECT has_table_privilege('service_role', 'public.appointments', 'INSERT,SELECT,UPDATE')::text
              || ',' ||
              has_table_privilege('service_role', 'public.appointment_services', 'INSERT,SELECT,UPDATE')::text
              || ',' ||
              has_sequence_privilege('service_role', 'public.appointments_id_seq', 'USAGE,SELECT')::text
              || ',' ||
              has_sequence_privilege('service_role', 'public.appointment_services_id_seq', 'USAGE,SELECT')::text;
          `),
        ).toBe("true,true,true,true");

        const customer = "11111111-1111-4111-8111-111111111101";
        const header = (start: string) =>
          JSON.stringify({
            salon_id: 1,
            customer_id: customer,
            staff_id: 56,
            start_time: start,
            end_time: start,
            status: "scheduled",
            notes: null,
          }).replace(/'/g, "''");

        const invokeAsServiceRole = (start: string) =>
          q(`
            BEGIN;
            SET LOCAL ROLE service_role;
            SELECT 'created:' || public.create_appointment_with_services_atomic(
              '${header(start)}'::jsonb,
              '[
                {"service_id":101,"staff_id":56,"start_time":"${start}","duration_minutes":20,"price":25,"vat_rate":22}
              ]'::jsonb
            )::text;
            ROLLBACK;
          `);
        const invokerOutput = invokeAsServiceRole("2026-11-29 09:00:00");
        expect(invokerOutput).toContain("created:");
        expect(Number(invokerOutput.split("created:").pop() ?? "NaN")).toBeGreaterThan(0);

        // --- success (multi-service) ---
        const okId = q(`
          SELECT public.create_appointment_with_services_atomic(
            '${header("2026-11-29 10:00:00")}'::jsonb,
            '[
              {"service_id":101,"staff_id":56,"start_time":"2026-11-29 10:00:00","duration_minutes":20,"price":25,"vat_rate":22},
              {"service_id":102,"staff_id":56,"start_time":"2026-11-29 10:20:00","duration_minutes":30,"price":20,"vat_rate":22}
            ]'::jsonb
          )::text;
        `);
        expect(Number(okId)).toBeGreaterThan(0);
        expect(counts(q)).toEqual({ appointments: 1, services: 2 });
        const endTime = q(`SELECT end_time::text FROM public.appointments WHERE id = ${okId};`);
        expect(endTime).toContain("10:50:00");

        // --- conflict during line insert (after header would be written) ---
        // Existing busy 10:00–10:50 staff 56; new create tries overlapping 10:30 line
        // → trigger raises mid-RPC → full rollback → zero new rows.
        const beforeConflict = counts(q);
        let conflictMsg = "";
        try {
          q(`
            SELECT public.create_appointment_with_services_atomic(
              '${header("2026-11-29 10:30:00")}'::jsonb,
              '[
                {"service_id":101,"staff_id":56,"start_time":"2026-11-29 10:30:00","duration_minutes":30,"price":25,"vat_rate":22}
              ]'::jsonb
            );
          `);
        } catch (e) {
          conflictMsg = String(e);
        }
        expect(conflictMsg).toContain(STAFF_SLOT_CONFLICT_MESSAGE);
        expect(httpStatusForCreateError(STAFF_SLOT_CONFLICT_MESSAGE)).toBe(409);
        expect(counts(q)).toEqual(beforeConflict);

        // --- non-conflict failure mid-lines (simulates 500 path) ---
        // First line OK shape; second line duration_minutes=0 violates CHECK → TX abort.
        const beforeFail = counts(q);
        let failMsg = "";
        try {
          q(`
            SELECT public.create_appointment_with_services_atomic(
              '${header("2026-11-29 14:00:00")}'::jsonb,
              '[
                {"service_id":101,"staff_id":57,"start_time":"2026-11-29 14:00:00","duration_minutes":20,"price":25,"vat_rate":22},
                {"service_id":102,"staff_id":57,"start_time":"2026-11-29 14:20:00","duration_minutes":0,"price":20,"vat_rate":22}
              ]'::jsonb
            );
          `);
        } catch (e) {
          failMsg = String(e);
        }
        expect(failMsg.length).toBeGreaterThan(0);
        expect(failMsg).not.toContain(STAFF_SLOT_CONFLICT_MESSAGE);
        expect(httpStatusForCreateError(failMsg)).toBe(500);
        expect(counts(q)).toEqual(beforeFail);
      } finally {
        try {
          execFileSync("docker", ["rm", "-f", name], { stdio: ["ignore", "pipe", "pipe"] });
        } catch {
          /* ignore */
        }
      }
    },
    120_000,
  );
});

describe("POST /api/agenda/appointments create path (static)", () => {
  it("uses atomic RPC before exposing appointment_id and maps conflict to 409", () => {
    const route = readFileSync(
      join(ROOT, "app/api/agenda/appointments/route.ts"),
      "utf8",
    );
    expect(route).toMatch(/createAppointmentWithServicesAtomic/);
    expect(route).toMatch(/status: 409/);
    expect(route).not.toMatch(/syncAppointmentHeaderFromDb/);
    expect(route).not.toMatch(/from\\(\"appointment_services\"\\)\\.delete/);
    expect(route).not.toMatch(/from\\(\"appointments\"\\)\\.delete/);
    // No early 409 return on line insert that skips compensating delete / RPC.
    expect(route).not.toMatch(/from\("appointment_services"\)\.insert/);
    const rpcIdx = route.indexOf("createAppointmentWithServicesAtomic");
    const conflict409 = route.indexOf("status: 409");
    expect(rpcIdx).toBeGreaterThan(0);
    expect(conflict409).toBeGreaterThan(rpcIdx);
  });
});
