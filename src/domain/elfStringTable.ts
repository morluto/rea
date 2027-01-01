export type ElfStringTableObservation =
  | {
      readonly state: "outside";
      readonly bytes: null;
      readonly examinedBytes: 0;
      readonly contentBytes: 0;
    }
  | {
      readonly state: "terminated";
      readonly bytes: Buffer;
      readonly examinedBytes: number;
      readonly contentBytes: number;
    }
  | {
      readonly state: "truncated";
      readonly bytes: null;
      readonly scanLimited: boolean;
      readonly examinedBytes: number;
      readonly contentBytes: number;
    };

export const observeElfStringTableEntry = (
  table: Buffer,
  offset: number,
  maximumBytes: number,
): ElfStringTableObservation => {
  if (offset < 0)
    return { state: "outside", bytes: null, examinedBytes: 0, contentBytes: 0 };
  return observeElfStringTableWindow(
    table.subarray(offset, offset + maximumBytes),
    table.length - offset,
  );
};

export const observeElfStringTableWindow = (
  window: Buffer,
  remaining: number,
): ElfStringTableObservation => {
  if (remaining <= 0)
    return { state: "outside", bytes: null, examinedBytes: 0, contentBytes: 0 };
  const end = window.indexOf(0);
  if (end < 0)
    return {
      state: "truncated",
      bytes: null,
      scanLimited: window.length < remaining,
      examinedBytes: window.length,
      contentBytes: window.length,
    };
  return {
    state: "terminated",
    bytes: window.subarray(0, end),
    examinedBytes: end + 1,
    contentBytes: end,
  };
};

export function elfStringTableText(
  observed: Extract<ElfStringTableObservation, { state: "terminated" }>,
): string;
export function elfStringTableText(
  observed: ElfStringTableObservation,
): string | null;
export function elfStringTableText(
  observed: ElfStringTableObservation,
): string | null {
  return observed.bytes?.toString("latin1") ?? null;
}
