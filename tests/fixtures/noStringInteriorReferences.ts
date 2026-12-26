export const noStringInteriorReferences = (address: string, size: number) => ({
  procedure: {
    address,
    name: "text",
    symbol: null,
    classification: null,
    body: { available: false, reason: "A byte range was selected" },
  },
  direction: "incoming",
  references: [],
  reference_kinds_available: true,
  unresolved_calls: [],
  range: {
    start: address,
    end: `0x${(Number(address) + size - 1).toString(16)}`,
  },
});
