import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { buildBinary } from "plist";

import { machoSectionCarrier } from "../../src/artifacts/apple/MachoSectionCarrier.fixture.js";
import { minimalMachoImage } from "./nativeHeaders.js";
import { CPU_ARM64, CPU_X86_64, universalMacho } from "./universalMacho.js";

type PlistValue =
  | string
  | boolean
  | number
  | Buffer
  | readonly PlistValue[]
  | { readonly [key: string]: PlistValue };

const xmlValue = (value: PlistValue): string => {
  if (typeof value === "string")
    return `<string>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</string>`;
  if (typeof value === "boolean") return value ? "<true/>" : "<false/>";
  if (typeof value === "number") return `<integer>${String(value)}</integer>`;
  if (Buffer.isBuffer(value)) return `<data>${value.toString("base64")}</data>`;
  if (Array.isArray(value))
    return `<array>${value.map(xmlValue).join("")}</array>`;
  return `<dict>${Object.entries(value)
    .map(([key, member]) => `<key>${key}</key>${xmlValue(member)}`)
    .join("")}</dict>`;
};

export const xmlPlist = (value: PlistValue): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">${xmlValue(value)}</plist>\n`;

export const binaryPlist = (value: PlistValue): Buffer =>
  Buffer.from(buildBinary(value as Parameters<typeof buildBinary>[0]));

export interface HelperSections {
  readonly info?: PlistValue | Buffer;
  readonly launchd?: PlistValue | Buffer;
}

const helperSlice = (
  { info, launchd }: HelperSections,
  cpuType: number,
): Buffer => {
  const sections = [
    ["__info_plist", info],
    ["__launchd_plist", launchd],
  ] as const;
  const present = sections.flatMap(([name, value]) =>
    value === undefined
      ? []
      : [
          {
            name,
            blob: Buffer.isBuffer(value) ? value : Buffer.from(xmlPlist(value)),
          },
        ],
  );
  return machoSectionCarrier(
    present.map(({ blob }) => blob),
    {
      wide: true,
      little: true,
      cpuType,
      segmentName: "__TEXT",
      sectionName: present.map(({ name }) => name),
      maxProtection: 5,
      initialProtection: 5,
    },
  );
};

export const appleHelper = (sections: HelperSections): Buffer =>
  helperSlice(sections, CPU_ARM64);

export const universalAppleHelper = (
  intel: HelperSections,
  arm: HelperSections,
): Buffer =>
  universalMacho([
    {
      bytes: helperSlice(intel, CPU_X86_64),
      cpuType: CPU_X86_64,
      cpuSubtype: 3,
    },
    { bytes: helperSlice(arm, CPU_ARM64), cpuType: CPU_ARM64, cpuSubtype: 0 },
  ]).bytes;

export const AGENT_PLIST =
  "Contents/Library/LaunchAgents/com.example.agent.plist";
export const HELPER = "Contents/Library/LaunchServices/com.example.host.helper";
export const WORKER = "Contents/XPCServices/Worker.xpc";
export const MENU = "Contents/Library/LoginItems/Menu.app";
export const FILTER =
  "Contents/Library/SystemExtensions/com.example.host.filter.systemextension";
export const HELPER_REQUIREMENT =
  'identifier "com.example.host.helper" and anchor apple generic';
export const CLIENT_REQUIREMENT =
  'identifier "com.example.host" and anchor apple generic';

export const HELPER_SECTIONS = {
  info: { SMAuthorizedClients: [CLIENT_REQUIREMENT] },
  launchd: {
    Label: "com.example.host.helper",
    MachServices: { "com.example.host.helper": true },
  },
} as const satisfies HelperSections;

export const AGENT = {
  Label: "com.example.agent",
  BundleProgram: "Contents/Resources/agentd",
  MachServices: { "com.example.agent.xpc": true },
  AssociatedBundleIdentifiers: ["com.example.host"],
} as const;

export type HostFiles = Readonly<Record<string, string | Buffer | null>>;

export const hostApplicationFiles = (
  changes: HostFiles = {},
): Record<string, string | Buffer> => {
  const program = Buffer.from(minimalMachoImage());
  const files: HostFiles = {
    "Contents/Info.plist": xmlPlist({
      CFBundleIdentifier: "com.example.host",
      SMPrivilegedExecutables: {
        "com.example.host.helper": HELPER_REQUIREMENT,
      },
    }),
    "Contents/MacOS/Host": program,
    "Contents/Resources/agentd": program,
    [AGENT_PLIST]: xmlPlist(AGENT),
    [`${WORKER}/Contents/Info.plist`]: xmlPlist({
      CFBundleIdentifier: "com.example.host.worker",
      XPCService: { ServiceType: "Application", RunLoopType: "dispatch_main" },
    }),
    [`${MENU}/Contents/Info.plist`]: xmlPlist({
      CFBundleIdentifier: "com.example.host.menu",
    }),
    [`${FILTER}/Contents/Info.plist`]: xmlPlist({
      CFBundleIdentifier: "com.example.host.filter",
    }),
    [HELPER]: appleHelper(HELPER_SECTIONS),
    ...changes,
  };
  return Object.fromEntries(
    Object.entries(files).flatMap(([path, content]) =>
      content === null ? [] : [[path, content]],
    ),
  );
};

export const writeHostApplication = async (
  directory: string,
  changes: HostFiles = {},
): Promise<string> => {
  const application = join(directory, "Host.app");
  for (const [path, content] of Object.entries(hostApplicationFiles(changes))) {
    const destination = join(application, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, content);
  }
  return application;
};
