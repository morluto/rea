import type { Transport } from "@modelcontextprotocol/server";

const ownerClosedTransports = new WeakSet<Transport>();

export const markTransportOwnerClose = (transport: Transport): void => {
  ownerClosedTransports.add(transport);
};

export const transportClosedByOwner = (transport: Transport): boolean =>
  ownerClosedTransports.has(transport);
