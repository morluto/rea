export const MAX_CLI_SESSION_FRAME_BYTES: number;

export function encodeCliSessionFrame(value: unknown): Buffer;

export function createCliSessionFrameReader(
  onFrame: (value: unknown) => void,
): {
  (chunk: Buffer | string): void;
  finish(): void;
};
