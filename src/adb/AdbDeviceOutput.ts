import { isUtf8 } from "node:buffer";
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

import { pngSignatureOffset } from "../domain/pngHeader.js";
import { parseAdbTransportIdentity } from "../domain/adb/adbTransportIdentity.js";

const NO_SERIAL_PLACEHOLDER = "(no serial number)";

const DEVICE_FIELD = /^([a-z_]+):(.*)$/u;

const NO_PERMISSIONS_HELP = /^permissions(?:;|$)/u;

interface AdbDeviceLine {
  readonly serial: string;
  readonly state: AdbDeviceObservation["state"];
  readonly fields: ReadonlyMap<string, string>;
}

const parseAdbDeviceLine = (line: string): AdbDeviceLine | null => {
  const tokens = Array.from(line.matchAll(/\S+/gu));
  if (tokens[0]?.index !== 0) return null;
  const fields = new Map<string, string>();
  let end = tokens.length;
  for (; end > 2; end -= 1) {
    const field = DEVICE_FIELD.exec(tokens[end - 1]![0]);
    if (field === null) break;
    const [, key, value] = field;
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

export const isDaemonStartingNotice = (line: string): boolean =>
  /^\* daemon not running(?:; starting now at [^\r\n]*|\. starting it now on port \d+ \*)$/u.test(
    line,
  );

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

const SCREENCAP_NOTICE_LINE = /^[\t\r\n\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]+\n$/u;

export const splitScreencapOutput = (
  output: Buffer,
): { readonly png: Buffer; readonly notice: string | null } => {
  const unsplit = { png: output, notice: null };
  const offset = pngSignatureOffset(output);
  if (offset <= 0) return unsplit;
  const prefix = output.subarray(0, offset);
  const text = prefix.toString("utf8");
  if (!isUtf8(prefix) || !SCREENCAP_NOTICE_LINE.test(text)) return unsplit;
  const notice = text.trim();
  return {
    png: output.subarray(offset),
    notice: notice === "" ? null : notice,
  };
};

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
    const serial =
      parsed.serial === NO_SERIAL_PLACEHOLDER ? null : parsed.serial;
    const field = (key: "usb" | "product" | "model" | "device") => {
      const value = fields.get(key);
      return value === undefined || value === "" ? null : value;
    };
    const usb = field("usb");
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

const EMULATOR_PROPERTIES = ["ro.boot.qemu", "ro.kernel.qemu"] as const;

const DEVICE_PROPERTY_WHITELIST = [
  "ro.build.version.release",
  "ro.build.version.sdk",
  "ro.build.version.security_patch",
  "ro.build.id",
  "ro.build.fingerprint",
  "ro.build.characteristics",
  "ro.debuggable",
  ...EMULATOR_PROPERTIES,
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
  const reported = EMULATOR_PROPERTIES.flatMap(
    (name) => values.get(name) ?? [],
  );
  return {
    properties,
    emulatorObserved: reported.length === 0 ? null : reported.includes("1"),
  };
};

export interface AdbPackageEntry {
  readonly package_name: string;
  readonly base_apk_device_path: string;
}

const PACKAGE_LINE = /^package:(.+)=([^\s=]+)$/u;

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

export interface AdbPackagePathEntry {
  readonly device_path: string;
  readonly file_name: string;
  readonly role: "base" | "split" | "unknown";
}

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
