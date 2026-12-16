/**
 * Parsers for the exact adb and Package Manager output formats REA consumes.
 *
 * Each parser preserves what the tool actually printed: unparseable lines are
 * sampled and counted rather than silently dropped, and derived
 * classifications carry their evidence basis.
 */

import {
  adbHostFileName,
  type AdbHostFileNameReason,
} from "./AdbHostFileName.js";
import {
  collectUnparsedLines,
  type AdbUnparsedLines,
} from "./AdbUnparsedLines.js";
import {
  ADB_DEVICE_STATES,
  type AdbDeviceObservation,
} from "../domain/adb/adbDeviceAnalysis.js";

import { parseAdbTransportIdentity } from "../domain/adb/adbTransportIdentity.js";

/**
 * AOSP `transport.cpp append_transport()` substitutes this literal when the transport has no
 * serial to report — `client/usb_linux.cpp` keeps an empty serial for a device that cannot report
 * one during early bringup (http://b/20883914) and still registers the transport.
 */
const NO_SERIAL_PLACEHOLDER = "(no serial number)";

/** One trailing long-listing field, such as `usb:1-1`, `model:Pixel_7` or `transport_id:4`. */
const DEVICE_FIELD = /^([a-z_]+):(.*)$/u;

/**
 * adb prints `no permissions[ (reason)]; see [URL]`, where the reason is free text, and omits the
 * reason on a host where it finds no udev problem to name, so `;` can follow `permissions`.
 */
const NO_PERMISSIONS_HELP = /^permissions(?:;|$)/u;

interface AdbDeviceLine {
  /** Everything before the state, without the column padding; may contain spaces. */
  readonly serial: string;
  readonly state: AdbDeviceObservation["state"];
  /** Field values by key; the rightmost wins, and `transport_id` only as the final token. */
  readonly fields: ReadonlyMap<string, string>;
}

/**
 * Split one `adb devices` line into serial, state, and trailing fields.
 *
 * `append_transport()` prints the serial (padded with `%-22s` in the long listing, followed by a
 * tab in the short one), the state, then the long listing's devpath (`usb:...`), `product:`,
 * `model:`, `device:`, and `transport_id:` last so that a parser "can always find it by scanning
 * backwards". The serial is not always one token: the placeholder above has spaces, and a
 * wireless-debugging transport is named after its mDNS instance, which the platform renames to
 * `adb-<serial>-<id> (2)` when an earlier instance is still advertised. So the fields are read
 * from the right, the state is the word before them, and the serial is everything before the
 * state. `no permissions` is followed by free-text help instead, so it is found from the left.
 */
const parseAdbDeviceLine = (line: string): AdbDeviceLine | null => {
  const tokens = Array.from(line.matchAll(/\S+/gu));
  if (tokens[0]?.index !== 0) return null;
  const fields = new Map<string, string>();
  let end = tokens.length;
  // Leave at least a serial and a state before the fields.
  for (; end > 2; end -= 1) {
    const field = DEVICE_FIELD.exec(tokens[end - 1]![0]);
    if (field === null) break;
    const [, key, value] = field;
    // Only the final token is the transport's ID; an earlier one is metadata with that spelling.
    if (key === "transport_id" && end !== tokens.length) continue;
    if (!fields.has(key!)) fields.set(key!, value!);
  }
  const stateToken = tokens[end - 1]!;
  const state =
    end > 1
      ? ADB_DEVICE_STATES.find((name) => name === stateToken[0])
      : undefined;
  if (state !== undefined)
    return {
      serial: line.slice(0, stateToken.index).trimEnd(),
      state,
      fields,
    };
  const noPermissions = tokens.findIndex(
    (token, index) =>
      index > 0 &&
      index + 1 < end &&
      token[0] === "no" &&
      NO_PERMISSIONS_HELP.test(tokens[index + 1]![0]),
  );
  return noPermissions === -1
    ? null
    : {
        serial: line.slice(0, tokens[noPermissions]!.index).trimEnd(),
        state: "no permissions",
        fields,
      };
};

/**
 * adb prints a wireless-debugging transport's serial as the mDNS instance
 * `<instance>._adb._tcp` or `<instance>._adb-tls-connect._tcp`. That serial
 * has neither a colon nor a `usb:` field.
 */
const isAdbMdnsTcpSerial = (serial: string): boolean =>
  serial.endsWith("._adb._tcp") || serial.endsWith("._adb-tls-connect._tcp");

const normalizeAdbOutputLine = (rawLine: string): string => rawLine.trimEnd();

export const isSuccessfulDaemonStartNotice = (line: string): boolean =>
  line === "* daemon started successfully" ||
  line === "* daemon started successfully *";

export const hasSuccessfulDaemonStartNotice = (output: string): boolean =>
  output
    .split(/\r?\n/u)
    .some((rawLine) =>
      isSuccessfulDaemonStartNotice(normalizeAdbOutputLine(rawLine)),
    );

/** Host-side startup line, shared by failure and successful probe parsing. */
export const isDaemonStartingNotice = (line: string): boolean =>
  /^\* daemon not running(?:; starting now at [^\r\n]*|\. starting it now on port \d+ \*)$/u.test(
    line,
  );

/** No diagnostics beyond a completed, recognized startup sequence. */
export const hasOnlySuccessfulAdbStartupNotices = (output: string): boolean => {
  let started = false;
  for (let offset = 0; offset < output.length;) {
    const newline = output.indexOf("\n", offset);
    const line = normalizeAdbOutputLine(
      output.slice(offset, newline === -1 ? output.length : newline),
    );
    if (isSuccessfulDaemonStartNotice(line)) started = true;
    else if (isDaemonStartingNotice(line)) started = false;
    else return false;
    offset = newline === -1 ? output.length : newline + 1;
  }
  return started;
};

/**
 * Parse `adb devices -l` device lines. The banner, blank lines, and the
 * daemon startup notices adb prints on first use are recognized separately;
 * every other unrecognized line is sampled and counted for honest reporting.
 */
export const parseAdbDevicesOutput = (
  stdout: string,
  stderr = "",
): {
  devices: readonly AdbDeviceObservation[];
  unparsedLines: AdbUnparsedLines;
  daemonStarted: boolean;
} => {
  const devices: AdbDeviceObservation[] = [];
  const unparsed = collectUnparsedLines();
  let daemonStarted = false;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = normalizeAdbOutputLine(rawLine);
    if (isSuccessfulDaemonStartNotice(line)) {
      daemonStarted = true;
      continue;
    }
    if (line === "" || line.startsWith("List of devices attached")) continue;
    if (line.startsWith("* daemon")) continue;
    const parsed = parseAdbDeviceLine(line);
    if (parsed === null) {
      if (rawLine.trim() !== "") unparsed.add(rawLine);
      continue;
    }
    const { state, fields } = parsed;
    // The placeholder names no device; two transports without a serial would otherwise be
    // indistinguishable, and the text cannot be passed to any device operation.
    const serial =
      parsed.serial === NO_SERIAL_PLACEHOLDER ? null : parsed.serial;
    const field = (key: "usb" | "product" | "model" | "device") => {
      const value = fields.get(key);
      return value === undefined || value === "" ? null : value;
    };
    const usb = field("usb");
    // Keep the exact source token, even an empty one, before decimal admission.
    const transportIdentity = parseAdbTransportIdentity(
      fields.get("transport_id") ?? null,
      rawLine,
    );
    const isEmulator = serial !== null && /^emulator-\d+$/u.test(serial);
    const kind = isEmulator
      ? ("emulator" as const)
      : usb !== null
        ? ("physical" as const)
        : ("unknown" as const);
    devices.push({
      serial,
      state,
      transport:
        usb !== null
          ? "usb"
          : isEmulator ||
              (serial !== null &&
                (serial.includes(":") || isAdbMdnsTcpSerial(serial)))
            ? "tcp"
            : "unknown",
      product: field("product"),
      model: field("model"),
      device: field("device"),
      transport_identity: transportIdentity,
      kind,
      kind_basis:
        kind === "emulator"
          ? "emulator_serial_prefix"
          : kind === "physical"
            ? "usb_transport"
            : "none",
    });
  }
  if (!daemonStarted && stderr !== "") {
    daemonStarted = hasSuccessfulDaemonStartNotice(stderr);
  }
  return { devices, unparsedLines: unparsed.facts(), daemonStarted };
};

/**
 * Properties projected from a `getprop` dump. The whitelist keeps device
 * inspection to build identity facts; a full dump is out of scope.
 */
const DEVICE_PROPERTY_WHITELIST = [
  "ro.build.version.release",
  "ro.build.version.sdk",
  "ro.build.version.security_patch",
  "ro.build.id",
  "ro.build.fingerprint",
  "ro.build.characteristics",
  "ro.debuggable",
  "ro.kernel.qemu",
  "ro.product.brand",
  "ro.product.device",
  "ro.product.manufacturer",
  "ro.product.model",
  "ro.product.cpu.abilist",
] as const;

export interface AdbDeviceProperty {
  readonly name: string;
  readonly value: string;
}

/** Parse a full `getprop` dump into `[name]: [value]` pairs. */
export const parseGetpropOutput = (
  stdout: string,
): {
  properties: readonly AdbDeviceProperty[];
  emulatorObserved: boolean | null;
} => {
  const values = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const match = /^\[([^\]]+)\]:\s*\[(.*)\]$/u.exec(rawLine.trim());
    if (match === null) continue;
    values.set(match[1]!, match[2]!);
  }
  const properties = DEVICE_PROPERTY_WHITELIST.flatMap((name) => {
    const value = values.get(name);
    return value === undefined
      ? []
      : [{ name, value } satisfies AdbDeviceProperty];
  });
  const qemu = values.get("ro.kernel.qemu");
  return {
    properties,
    emulatorObserved: qemu === undefined ? null : qemu === "1",
  };
};

/** One installed package exactly as `pm list packages -f` reports it. */
export interface AdbPackageEntry {
  readonly package_name: string;
  readonly base_apk_device_path: string;
}

const PACKAGE_LINE = /^package:(.+)=([^\s=]+)$/u;

/** Parse `pm list packages -f` lines, sampling and counting unrecognized lines. */
export const parsePackageListOutput = (
  stdout: string,
): {
  packages: readonly AdbPackageEntry[];
  unparsedLines: AdbUnparsedLines;
} => {
  const packages: AdbPackageEntry[] = [];
  const unparsed = collectUnparsedLines();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const match = PACKAGE_LINE.exec(line);
    if (match === null) {
      unparsed.add(rawLine);
      continue;
    }
    packages.push({
      package_name: match[2]!,
      base_apk_device_path: match[1]!,
    });
  }
  return { packages, unparsedLines: unparsed.facts() };
};

/** Quote raw device paths for prose without allowing bidi or invisible text. */
export const displayDevicePath = (devicePath: string): string => {
  let excerpt = "";
  let count = 0;
  for (const character of devicePath) {
    if (count === 160) break;
    excerpt += character;
    count += 1;
  }
  const quoted = JSON.stringify(excerpt).replace(
    /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu,
    (character) =>
      character === " "
        ? character
        : `\\u{${character.codePointAt(0)!.toString(16).toUpperCase()}}`,
  );
  return excerpt.length === devicePath.length ? quoted : `${quoted} (excerpt)`;
};

/** One APK of an installed package exactly as `pm path` reports it. */
export interface AdbPackagePathEntry {
  readonly device_path: string;
  readonly file_name: string;
  readonly role: "base" | "split" | "unknown";
}

/**
 * Parse `pm path PACKAGE` lines. The base/split role is derived from the file
 * name (`base.apk`, `split_*.apk`), which is the only signal the output
 * carries; any other name reports an unknown role.
 */
export const parsePmPathOutput = (
  stdout: string,
  platform: NodeJS.Platform,
): {
  paths: readonly AdbPackagePathEntry[];
  rejectedPaths: readonly {
    device_path: string;
    reason: AdbHostFileNameReason;
  }[];
  unparsedLines: AdbUnparsedLines;
} => {
  const paths: AdbPackagePathEntry[] = [];
  const rejectedPaths: {
    device_path: string;
    reason: AdbHostFileNameReason;
  }[] = [];
  const unparsed = collectUnparsedLines();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (rawLine === "") continue;
    const match = /^package:(.*)$/u.exec(rawLine);
    if (match === null) {
      unparsed.add(rawLine);
      continue;
    }
    const devicePath = match[1]!;
    const validated = adbHostFileName(devicePath, platform);
    if (!validated.ok) {
      rejectedPaths.push({
        device_path: devicePath,
        reason: validated.reason,
      });
      continue;
    }
    const fileName = validated.fileName;
    paths.push({
      device_path: devicePath,
      file_name: fileName,
      role:
        fileName === "base.apk"
          ? "base"
          : fileName.startsWith("split_") && fileName.endsWith(".apk")
            ? "split"
            : "unknown",
    });
  }
  return { paths, rejectedPaths, unparsedLines: unparsed.facts() };
};
