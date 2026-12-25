import { gdbMiConstText, parseGdbMiStreamRecord } from "./GdbMiRecord.js";

export const GDB_PROVIDER_IDENTITY = {
  id: "gnu.gdb",
  name: "GNU GDB",
  version: null,
} as const;

export const GDB_OBSERVATION_AUTHORITY = "controlled-replay" as const;

export interface GdbProviderIdentity {
  readonly id: typeof GDB_PROVIDER_IDENTITY.id;
  readonly name: typeof GDB_PROVIDER_IDENTITY.name;
  readonly version: string | null;
}

export const gdbReportedVersion = (
  records: readonly string[],
): string | null => {
  const banner = records
    .map(parseGdbMiStreamRecord)
    .find((record) => record.ok && record.value.kind === "console");
  const text = banner?.ok ? gdbMiConstText(banner.value.value) : undefined;
  const line = text?.split("\n", 1)[0]?.trim() ?? "";
  if (!line.startsWith("GNU gdb ")) return null;
  const version = line.slice(line.lastIndexOf(" ") + 1);
  return /^\d/u.test(version) ? version : null;
};
