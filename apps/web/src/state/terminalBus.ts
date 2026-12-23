type OutputHandler = (data: string) => void;
type ExitHandler = (code: number | null) => void;

const outputHandlers = new Map<string, Set<OutputHandler>>();
const exitHandlers = new Map<string, Set<ExitHandler>>();

export function emitTerminalOutput(id: string, data: string) {
  const set = outputHandlers.get(id);
  if (!set) return;
  for (const fn of set) fn(data);
}

export function emitTerminalExit(id: string, code: number | null) {
  const set = exitHandlers.get(id);
  if (!set) return;
  for (const fn of set) fn(code);
}

export function subscribeTerminal(id: string, onOutput: OutputHandler, onExit: ExitHandler): () => void {
  let outs = outputHandlers.get(id);
  if (!outs) {
    outs = new Set();
    outputHandlers.set(id, outs);
  }
  outs.add(onOutput);

  let exits = exitHandlers.get(id);
  if (!exits) {
    exits = new Set();
    exitHandlers.set(id, exits);
  }
  exits.add(onExit);

  return () => {
    outs?.delete(onOutput);
    if (outs?.size === 0) outputHandlers.delete(id);
    exits?.delete(onExit);
    if (exits?.size === 0) exitHandlers.delete(id);
  };
}
