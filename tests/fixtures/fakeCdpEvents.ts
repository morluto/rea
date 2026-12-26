import {
  receiveCdpEvent,
  type CdpConnection,
  type CdpEvent,
} from "../../src/browser/CdpConnection.js";

export const fakeCdpEvents = (): {
  readonly onEvent: CdpConnection["onEvent"];
  readonly emit: (event: CdpEvent) => void;
  readonly listenerCount: () => number;
} => {
  const listeners = new Set<Parameters<CdpConnection["onEvent"]>[0]>();
  return {
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (event) => {
      const received = {
        ...receiveCdpEvent(event),
        wireBytes: Buffer.byteLength(JSON.stringify(event), "utf8"),
      };
      for (const listener of [...listeners]) listener(received);
    },
    listenerCount: () => listeners.size,
  };
};
