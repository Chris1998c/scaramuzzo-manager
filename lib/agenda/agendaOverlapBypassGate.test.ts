import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Bypass overlap (`app.allow_staff_slot_overlap` / RPC agenda_*):
 * - EXECUTE solo service_role (no anon/authenticated)
 * - chiamate TS solo da route /api/agenda/* dopo gate authz sede
 */
describe("agenda overlap bypass gate (static)", () => {
  const migration = readFileSync(
    join(
      process.cwd(),
      "supabase/migrations/20261205140000_agenda_staff_slot_overlap_guc_bypass.sql",
    ),
    "utf8",
  );

  it("RPC agenda_* revocate da anon/authenticated, grant solo service_role", () => {
    for (const fn of [
      "agenda_insert_appointment_service",
      "agenda_update_appointment_service",
    ]) {
      expect(migration).toMatch(
        new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}[\\s\\S]*FROM anon`),
      );
      expect(migration).toMatch(
        new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}[\\s\\S]*FROM authenticated`),
      );
      expect(migration).toMatch(
        new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}[\\s\\S]*TO service_role`),
      );
    }
  });

  it("wrapper TS usato solo dalle route Agenda API", () => {
    const roots = ["app", "lib", "components", "scripts"];
    const hits: string[] = [];

    function walk(dir: string) {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        if (name.name === "node_modules" || name.name === ".next") continue;
        const p = join(dir, name.name);
        if (name.isDirectory()) {
          walk(p);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(name.name)) continue;
        if (p.endsWith("agendaAppointmentServiceWrite.ts")) continue;
        if (p.endsWith("agendaOverlapBypassGate.test.ts")) continue;
        const src = readFileSync(p, "utf8");
        if (
          src.includes("agendaInsertAppointmentService") ||
          src.includes("agendaUpdateAppointmentService")
        ) {
          hits.push(p.replace(process.cwd() + "/", ""));
        }
      }
    }

    for (const r of roots) walk(join(process.cwd(), r));

    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) {
      expect(h.startsWith("app/api/agenda/")).toBe(true);
    }
  });

  it("POST appointments: salon gate prima dell'insert con bypass", () => {
    const route = readFileSync(
      join(process.cwd(), "app/api/agenda/appointments/route.ts"),
      "utf8",
    );
    const post = route.slice(route.indexOf("export async function POST"));
    const salonIdx = post.indexOf("salon_id non consentito");
    const insertIdx = post.indexOf("agendaInsertAppointmentService");
    expect(salonIdx).toBeGreaterThan(0);
    expect(insertIdx).toBeGreaterThan(0);
    expect(salonIdx).toBeLessThan(insertIdx);
  });

  it("PATCH lines: salon gate prima dell'update con bypass", () => {
    const route = readFileSync(
      join(process.cwd(), "app/api/agenda/lines/[lineId]/route.ts"),
      "utf8",
    );
    const patch = route.slice(route.indexOf("export async function PATCH"));
    const salonIdx = patch.indexOf("salon_id non consentito");
    const updateIdx = patch.indexOf("agendaUpdateAppointmentService");
    expect(salonIdx).toBeGreaterThan(0);
    expect(updateIdx).toBeGreaterThan(0);
    expect(salonIdx).toBeLessThan(updateIdx);
  });
});
