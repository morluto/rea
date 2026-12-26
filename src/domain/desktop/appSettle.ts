import { sha256Hex } from "../../kernel/sha256Hex.js";

export interface SettleTiming {
  readonly intervalMs: number;
  readonly windowMs: number;
  readonly boundMs: number;
}

export const SETTLE_TIMING: SettleTiming = {
  intervalMs: 500,
  windowMs: 3_000,
  boundMs: 15_000,
};

const DATA_OBJECTS = "urn:agentenv:data-objects/v1";

const textField = (value: unknown, key: string): string | undefined => {
  const field =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)[key]
      : undefined;
  return typeof field === "string" ? field : undefined;
};

export const appFileDigests = (parts: readonly unknown[]): string =>
  JSON.stringify(
    parts
      .flatMap((part, index) => {
        if (textField(part, "kind") !== "file") return [];
        const { file, metadata } = part as {
          readonly file?: unknown;
          readonly metadata?: Record<string, unknown> | null;
        };
        const content = textField(file, "bytes") ?? textField(file, "uri");
        return [
          [
            textField(metadata?.[DATA_OBJECTS], "path") ?? `#${String(index)}`,
            sha256Hex(content ?? ""),
          ],
        ];
      })
      .sort(([left = ""], [right = ""]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
  );
