import type { IPty } from "@lydell/node-pty";

type TerminalExit = Parameters<Parameters<IPty["onExit"]>[0]>[0];

export const createTerminalExitLatch = (
  terminal: Pick<IPty, "onExit">,
): IPty["onExit"] => {
  let exit: TerminalExit | undefined;
  const listeners = new Set<(exit: TerminalExit) => unknown>();
  terminal.onExit((observed) => {
    exit = observed;
    for (const listener of listeners) listener(observed);
  });
  return (listener) => {
    listeners.add(listener);
    if (exit !== undefined) listener(exit);
    return { dispose: () => listeners.delete(listener) };
  };
};
