import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";

/** The main report's member name in the default fixture. */
export const ANDROID_BUGREPORT_FIXTURE_REPORT =
  "bugreport-fixture_device-BUILD.1-2026-01-02-03-04-05.txt";

/** A small dumpstate report in the line forms a real device writes. */
export const ANDROID_BUGREPORT_FIXTURE_TEXT = `========================================================
== dumpstate: 2026-01-02 03:04:05
========================================================

Build: BUILD.1
Build fingerprint: 'brand/product/fixture_device:16/BUILD.1/1:user/release-keys'
Bootloader: unknown
Radio: (unknown)
Network: (unknown)
Android SDK version: 36
Kernel: Linux version 6.6.0-fixture
Uptime: up 0 weeks, 0 days, 0 hours, 5 minutes
Bugreport format version: 2.0
Dumpstate info: id=1 pid=100 dry_run=0 parallel_run=1 strict_run=1 args=/system/bin/dumpstate -S bugreport_mode=

------ DUMPSYS CRITICAL (/system/bin/dumpsys) ------
-------------------------------------------------------------------------------
DUMP OF SERVICE CRITICAL SurfaceFlinger:
Service host process PID: 479
--------- 0.007s was the duration of dumpsys SurfaceFlinger, ending at: 2026-01-02 03:04:06
-------------------------------------------------------------------------------
DUMP OF SERVICE CRITICAL activity:
ACTIVITY MANAGER SETTINGS
--------- 0.765s was the duration of dumpsys activity, ending at: 2026-01-02 03:04:07
------ 2.434s was the duration of 'DUMPSYS CRITICAL' ------
------ 0.531s was the duration of 'DUMPSYS CRITICAL PROTO' ------
------ SYSTEM LOG (logcat -v threadtime -v printable -v uid -d *:v) ------
--------- beginning of main
01-02 03:04:00.000  1000   100   100 I fixture: started
------ 0.326s was the duration of 'SYSTEM LOG' ------
------ BLOCKED PROCESS WAIT-CHANNELS ------
------ 0.004s was the duration of 'BLOCKED PROCESS WAIT-CHANNELS' ------
------ DUMPSYS (/system/bin/dumpsys) ------
DUMP OF SERVICE activity:
ACTIVITY MANAGER SETTINGS
--------- 1.250s was the duration of dumpsys activity, ending at: 2026-01-02 03:04:09
------ 1.5s was the duration of 'DUMPSYS' ------
`;

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

export interface AndroidBugreportFixtureOptions {
  /** Replace or add members by logical path; `null` removes a default member. */
  readonly members?: Readonly<Record<string, string | Uint8Array | null>>;
  /** The main report's text. */
  readonly report?: string | Uint8Array;
  /** Compress members with deflate instead of storing them. */
  readonly deflate?: boolean;
}

/** Inert bugreport ZIP: version, main entry, report, log and copied files. */
export const androidBugreportFixture = async (
  options: AndroidBugreportFixtureOptions = {},
): Promise<Uint8Array> => {
  const report = options.report ?? ANDROID_BUGREPORT_FIXTURE_TEXT;
  const members = new Map<string, Uint8Array>([
    ["version.txt", encode("2.0")],
    ["proto/activity_CRITICAL.proto", Uint8Array.from([0x0a, 0x00])],
    ["FS/proc/meminfo", encode("MemTotal: 1 kB\n")],
    ["FS/data/tombstones/tombstone_00", encode("*** *** ***\n")],
    ["FS/data/tombstones/tombstone_00.pb", Uint8Array.from([0x08, 0x01])],
    ["FS/data/anr/anr_2026-01-01-00-00-00-000", encode("----- pid 1 -----\n")],
    [
      ANDROID_BUGREPORT_FIXTURE_REPORT,
      typeof report === "string" ? encode(report) : report,
    ],
    ["main_entry.txt", encode(ANDROID_BUGREPORT_FIXTURE_REPORT)],
    ["dumpstate_log.txt", encode("Duration of 'DUMPSYS CRITICAL': 2.43s\n")],
  ]);
  for (const [path, value] of Object.entries(options.members ?? {}))
    if (value === null) members.delete(path);
    else members.set(path, typeof value === "string" ? encode(value) : value);
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [path, bytes] of members)
    await writer.add(path, new Uint8ArrayReader(bytes), {
      level: options.deflate === true ? 6 : 0,
    });
  return writer.close();
};
