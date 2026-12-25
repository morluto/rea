import { expect, it } from "vitest";
import { createAuditdLogDecoder } from "./auditdLog.js";

const decode = (lines: readonly string[]) => {
  const bytes = Buffer.from(`${lines.join("\n")}\n`);
  const decoder = createAuditdLogDecoder(bytes.length);
  if (!decoder.ok) throw new Error(decoder.error.message);
  expect(decoder.value.write(bytes).ok).toBe(true);
  const finished = decoder.value.finish();
  if (!finished.ok) throw new Error(finished.error.message);
  return finished.value.metadata;
};

const record = (seconds: number, millis: number, serial: number): string =>
  `type=SYSCALL msg=audit(${String(seconds)}.${String(millis)}:${String(serial)}): success=yes`;

it.each([
  [
    "serial",
    [
      record(1700000000, 0, 999_999_999_999),
      record(1700000000, 0, 1_000_000_000_000),
      record(1700000000, 0, 1_000_000_000_001),
    ],
    [
      record(1700000000, 0, 1_000_000_000_000),
      record(1700000000, 0, 999_999_999_999),
    ],
  ],
  [
    "seconds",
    [
      record(999_999_999_999, 0, 1),
      record(1_000_000_000_000, 0, 1),
      record(1_000_000_000_001, 0, 1),
    ],
    [record(1_000_000_000_000, 0, 1), record(999_999_999_999, 0, 1)],
  ],
] as const)(
  "compares auditd ordering numerically when %s crosses 12 digits",
  (_field, monotonic, reversed) => {
    expect(decode(monotonic).out_of_order_record_count).toBe(0);
    expect(decode(reversed).out_of_order_record_count).toBe(1);
  },
);
