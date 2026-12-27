type MessageHandler = (message: string) => void;
type ExitHandler = (code: number | null) => void;

const messageHandlers = new Map<string, Set<MessageHandler>>();
const exitHandlers = new Map<string, Set<ExitHandler>>();

export function emitLspMessage(id: string, message: string) {
  const set = messageHandlers.get(id);
  if (!set) return;
  for (const fn of set) fn(message);
}

export function emitLspExit(id: string, code: number | null) {
  const set = exitHandlers.get(id);
  if (!set) return;
  for (const fn of set) fn(code);
}

export function subscribeLsp(id: string, onMessage: MessageHandler, onExit: ExitHandler): () => void {
  let msgs = messageHandlers.get(id);
  if (!msgs) {
    msgs = new Set();
    messageHandlers.set(id, msgs);
  }
  msgs.add(onMessage);

  let exits = exitHandlers.get(id);
  if (!exits) {
    exits = new Set();
    exitHandlers.set(id, exits);
  }
  exits.add(onExit);

  return () => {
    msgs?.delete(onMessage);
    if (msgs?.size === 0) messageHandlers.delete(id);
    exits?.delete(onExit);
    if (exits?.size === 0) exitHandlers.delete(id);
  };
}
