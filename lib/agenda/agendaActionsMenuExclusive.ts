/**
 * Un solo menu ⋮ aperto alla volta sull’Agenda.
 */
type Listener = (openId: string | null) => void;

let openId: string | null = null;
const listeners = new Set<Listener>();

export function getAgendaActionsMenuOpenId(): string | null {
  return openId;
}

export function setAgendaActionsMenuOpenId(next: string | null): void {
  if (openId === next) return;
  openId = next;
  for (const fn of listeners) fn(openId);
}

export function subscribeAgendaActionsMenu(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
