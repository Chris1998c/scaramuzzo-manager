/**
 * Serializza i salvataggi riga Agenda per appointment_id.
 * Il movimento a schermo resta immediato (optimistic fuori dalla coda).
 */
const tails = new Map<number, Promise<void>>();

/** Coda FIFO per appointment: un PATCH parte solo a coda libera. */
export function enqueueAppointmentLineSave(
  appointmentId: number,
  task: () => Promise<void>,
): Promise<void> {
  const id = Number(appointmentId);
  if (!Number.isFinite(id) || id <= 0) {
    return Promise.reject(new Error("enqueueAppointmentLineSave: appointmentId non valido"));
  }

  const prev = tails.get(id) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(task)
    .finally(() => {
      if (tails.get(id) === next) tails.delete(id);
    });
  tails.set(id, next);
  return next;
}

/** Solo per test: svuota le code in memoria. */
export function resetAppointmentLineSaveQueuesForTests() {
  tails.clear();
}

export type LineServerSnapshot = {
  start_time: string;
  staff_id: number | null;
  duration_minutes: number;
};

export type LineMutatePatch = {
  start_time?: string;
  staff_id?: number | null;
  duration_minutes?: number;
};

type CommitResult =
  | { ok: true; warning?: string }
  | { ok: false; error: Error };

/**
 * Orchestrazione drag/resize: UI immediata + PATCH serializzati + rollback
 * all'ultimo snapshot confermato dal server se fallisce l'intento corrente.
 */
export function createAppointmentLineMutator(args: {
  appointmentId: number;
  commit: (patch: LineMutatePatch) => Promise<CommitResult>;
  applyLocal: (patch: LineMutatePatch) => void;
  enqueue?: typeof enqueueAppointmentLineSave;
  onError?: (message: string) => void;
  onWarning?: (message: string) => void;
}) {
  const enqueue = args.enqueue ?? enqueueAppointmentLineSave;
  let seq = 0;
  let serverSnap: LineServerSnapshot | null = null;
  let syncing = false;
  const listeners = new Set<(v: boolean) => void>();

  function setSyncing(v: boolean) {
    if (syncing === v) return;
    syncing = v;
    for (const l of listeners) l(v);
  }

  function snapshotPatch(snap: LineServerSnapshot): LineMutatePatch {
    return {
      start_time: snap.start_time,
      staff_id: snap.staff_id,
      duration_minutes: snap.duration_minutes,
    };
  }

  function mergeSnap(snap: LineServerSnapshot, patch: LineMutatePatch): LineServerSnapshot {
    return {
      start_time: patch.start_time ?? snap.start_time,
      staff_id: patch.staff_id !== undefined ? patch.staff_id : snap.staff_id,
      duration_minutes:
        patch.duration_minutes !== undefined ? patch.duration_minutes : snap.duration_minutes,
    };
  }

  return {
    setServerSnapshot(snap: LineServerSnapshot) {
      serverSnap = { ...snap };
    },
    getServerSnapshot() {
      return serverSnap ? { ...serverSnap } : null;
    },
    isSyncing() {
      return syncing;
    },
    subscribeSyncing(listener: (v: boolean) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Applica subito in UI, poi serializza il commit. */
    mutate(patch: LineMutatePatch): Promise<void> {
      if (!serverSnap) {
        return Promise.reject(new Error("createAppointmentLineMutator: snapshot server mancante"));
      }
      const mySeq = ++seq;
      args.applyLocal(patch);
      setSyncing(true);

      return enqueue(args.appointmentId, async () => {
        if (mySeq !== seq) {
          // Superato prima dell'invio: non scrivere un PATCH stale.
          return;
        }

        const res = await args.commit(patch);

        if (mySeq !== seq) {
          // Completato in ritardo: aggiorna solo la verità server, non toccare UI.
          if (res.ok && serverSnap) {
            serverSnap = mergeSnap(serverSnap, patch);
          }
          return;
        }

        if (!res.ok) {
          if (serverSnap) args.applyLocal(snapshotPatch(serverSnap));
          args.onError?.(res.error.message);
          return;
        }

        if (serverSnap) serverSnap = mergeSnap(serverSnap, patch);
        if (res.warning) args.onWarning?.(res.warning);
      }).finally(() => {
        if (mySeq === seq) setSyncing(false);
      });
    },
  };
}
