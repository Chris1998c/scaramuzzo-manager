import { describe, expect, it, beforeEach, vi } from "vitest";
import {
  createAppointmentLineMutator,
  enqueueAppointmentLineSave,
  resetAppointmentLineSaveQueuesForTests,
  type LineMutatePatch,
} from "@/lib/agenda/appointmentLineSaveQueue";

function delay(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

beforeEach(() => {
  resetAppointmentLineSaveQueuesForTests();
});

describe("enqueueAppointmentLineSave", () => {
  it("runs tasks for the same appointment in order", async () => {
    const order: number[] = [];
    const a = enqueueAppointmentLineSave(10, async () => {
      await delay(30);
      order.push(1);
    });
    const b = enqueueAppointmentLineSave(10, async () => {
      order.push(2);
    });
    await Promise.all([a, b]);
    expect(order).toEqual([1, 2]);
  });

  it("does not block a different appointment", async () => {
    const order: string[] = [];
    const a = enqueueAppointmentLineSave(1, async () => {
      await delay(40);
      order.push("a");
    });
    const b = enqueueAppointmentLineSave(2, async () => {
      order.push("b");
    });
    await Promise.all([a, b]);
    expect(order[0]).toBe("b");
    expect(order).toContain("a");
  });
});

describe("createAppointmentLineMutator", () => {
  it("skips stale PATCH when a newer mutate is queued before send", async () => {
    const commits: LineMutatePatch[] = [];
    const ui: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let call = 0;

    const mutator = createAppointmentLineMutator({
      appointmentId: 42,
      applyLocal: (p) => {
        if (p.start_time) ui.push(p.start_time);
      },
      commit: async (patch) => {
        call += 1;
        if (call === 1) await firstGate;
        commits.push(patch);
        return { ok: true };
      },
    });
    mutator.setServerSnapshot({
      start_time: "2026-12-05T10:00:00",
      staff_id: 201,
      duration_minutes: 30,
    });

    const p1 = mutator.mutate({ start_time: "2026-12-05T10:15:00" });
    const p2 = mutator.mutate({ start_time: "2026-12-05T10:30:00" });
    // Prima della send: entrambi in coda; il primo turno vede seq già a 2 e skippa.
    releaseFirst();
    await Promise.all([p1, p2]);

    expect(ui).toEqual(["2026-12-05T10:15:00", "2026-12-05T10:30:00"]);
    expect(commits).toEqual([{ start_time: "2026-12-05T10:30:00" }]);
    expect(mutator.getServerSnapshot()?.start_time).toBe("2026-12-05T10:30:00");
  });

  it("keeps second write after an in-flight first completes out of intent order", async () => {
    const commits: string[] = [];
    const ui: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const mutator = createAppointmentLineMutator({
      appointmentId: 7,
      applyLocal: (p) => {
        if (p.start_time) ui.push(p.start_time);
      },
      commit: async (patch) => {
        if (patch.start_time === "2026-12-05T10:15:00") await firstGate;
        commits.push(String(patch.start_time));
        return { ok: true };
      },
    });
    mutator.setServerSnapshot({
      start_time: "2026-12-05T10:00:00",
      staff_id: 201,
      duration_minutes: 30,
    });

    const p1 = mutator.mutate({ start_time: "2026-12-05T10:15:00" });
    await delay(5);
    const p2 = mutator.mutate({ start_time: "2026-12-05T10:45:00" });
    releaseFirst();
    await Promise.all([p1, p2]);

    expect(commits).toEqual(["2026-12-05T10:15:00", "2026-12-05T10:45:00"]);
    expect(ui.at(-1)).toBe("2026-12-05T10:45:00");
    expect(mutator.getServerSnapshot()?.start_time).toBe("2026-12-05T10:45:00");
  });

  it("on reject of current intent rolls back to last server snapshot", async () => {
    const ui: string[] = [];
    const mutator = createAppointmentLineMutator({
      appointmentId: 9,
      applyLocal: (p) => {
        if (p.start_time) ui.push(p.start_time);
      },
      commit: async (patch) => {
        if (patch.start_time === "2026-12-05T11:00:00") {
          return { ok: false, error: new Error("slot occupato") };
        }
        return { ok: true };
      },
    });
    mutator.setServerSnapshot({
      start_time: "2026-12-05T10:00:00",
      staff_id: 201,
      duration_minutes: 30,
    });

    await mutator.mutate({ start_time: "2026-12-05T10:30:00" });
    expect(mutator.getServerSnapshot()?.start_time).toBe("2026-12-05T10:30:00");

    await mutator.mutate({ start_time: "2026-12-05T11:00:00" });
    expect(ui.at(-1)).toBe("2026-12-05T10:30:00");
    expect(mutator.getServerSnapshot()?.start_time).toBe("2026-12-05T10:30:00");
  });
});

describe("raw out-of-order writes (discrepancy without queue)", () => {
  it("last HTTP completion wins even if it is the older intent", async () => {
    let db = "T0";
    async function write(label: string, waitMs: number) {
      await delay(waitMs);
      db = label;
    }
    // Prima richiesta più lenta: arriva dopo la seconda.
    const first = write("T1", 40);
    const second = write("T2", 5);
    await Promise.all([first, second]);
    expect(db).toBe("T1");
  });
});
