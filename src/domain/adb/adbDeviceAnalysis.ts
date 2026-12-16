import {
  adbTransportIdentitySchema,
  adbTransportIdSchema,
} from "./adbTransportIdentity.js";
import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";
import { localPathStringSchema } from "../localPath.js";
import { IDENTIFIER_PATTERN } from "../stringPatterns.js";
import {
  adbClientIdentitySchema as client,
  adbPackageNameSchema as packageNameSchema,
  adbSerialSchema as deviceSerialSchema,
} from "./adbIdentity.js";
import {
  adbUiInputSchemas,
  adbUiResultSchemas,
  type AdbUiOperation,
  type AdbUiRequest,
} from "./adbUiAnalysis.js";
import type { EvidenceAuthority } from "../evidence.js";

export const ADB_DEVICE_OBSERVATION_AUTHORITY: EvidenceAuthority =
  "external-service";

export const ADB_COMPONENT_PATTERN =
  /^[A-Za-z0-9._\x2d]+\/[A-Za-z0-9._$\x2d]+$/u;

export const ADB_DEVICE_STATES = [
  "no permissions",
  "unauthorized",
  "authorizing",
  "offline",
  "recovery",
  "sideload",
  "connecting",
  "bootloader",
  "device",
  "unknown",
  "host",
  "rescue",
  "detached",
] as const;
export const adbDeviceStateSchema = z.enum(ADB_DEVICE_STATES);

const MAX_ADB_KEY_LENGTH = 256;
const keyStringSchema = z.string().min(1).max(MAX_ADB_KEY_LENGTH);
const keyCharacter = String.raw`[A-Za-z0-9._\x2d]`;
const keyPattern = new RegExp(`^${keyCharacter}+$`, "u");
const activityExtraKeySchema = keyStringSchema
  .regex(keyPattern, "Extra keys are identifiers")
  .describe("Extra key");
const MAX_ADB_ACTIVITY_EXTRA_VALUE_LENGTH = 2048;
const activityExtraStringValueSchema = z
  .string()
  .max(MAX_ADB_ACTIVITY_EXTRA_VALUE_LENGTH)
  .regex(/^[^\x00]*$/u, "Extra values cannot contain NUL");
const activityExtraNonEmptyValueSchema = activityExtraStringValueSchema.min(1);
const javaDecimalExtraValuePattern = /^-?\d+$/u;
const javaDecimalExtraValueSchema = (bits: 32 | 64) => {
  const upperBound = 1n << BigInt(bits - 1);
  const range = `signed ${String(bits)}-bit`;
  return z
    .string()
    .max(MAX_ADB_ACTIVITY_EXTRA_VALUE_LENGTH, { abort: true })
    .regex(javaDecimalExtraValuePattern, {
      message: "Integer extra values must be signed decimal text",
      abort: true,
    })
    .refine((value) => {
      const decimal = BigInt(value);
      return decimal >= -upperBound && decimal < upperBound;
    }, `Integer extra value is outside the ${range} range`)
    .describe(`Integer extra value as ${range} decimal text`);
};
export const MAX_ADB_ACTIVITY_EXTRAS = 16;
// Signs stay outside character classes so lint fixes cannot break JSON Schema
// consumers that compile the advertised pattern with JavaScript's v flag.
const javaFloatValuePattern =
  /^[\x01-\x20]*(?:\+|-)?(?:NaN|Infinity|(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE](?:\+|-)?\d+)?[fFdD]?|0[xX](?:[\da-fA-F]+(?:\.[\da-fA-F]*)?|\.[\da-fA-F]+)[pP](?:\+|-)?\d+[fFdD]?))[\x01-\x20]*$/u;
const activityExtraBooleanPattern = /^(true|false)$/u;
const activityExtraSchema = z.discriminatedUnion("type", [
  z.strictObject({
    key: activityExtraKeySchema,
    type: z.literal("string").describe("String extra value type"),
    value: activityExtraStringValueSchema.describe(
      "String extra value as text; an explicitly empty value is preserved",
    ),
  }),
  z.strictObject({
    key: activityExtraKeySchema,
    type: z.literal("boolean").describe("Boolean extra value type"),
    value: activityExtraNonEmptyValueSchema
      .regex(
        activityExtraBooleanPattern,
        "Boolean extra values must be true or false",
      )
      .describe("Boolean extra value as true or false text"),
  }),
  z.strictObject({
    key: activityExtraKeySchema,
    type: z.literal("int").describe("Integer extra value type"),
    value: javaDecimalExtraValueSchema(32),
  }),
  z.strictObject({
    key: activityExtraKeySchema,
    type: z.literal("long").describe("Long extra value type"),
    value: javaDecimalExtraValueSchema(64),
  }),
  z.strictObject({
    key: activityExtraKeySchema,
    type: z.literal("float").describe("Float extra value type"),
    value: activityExtraNonEmptyValueSchema
      .regex(
        javaFloatValuePattern,
        "Float extra value must be valid Java float text",
      )
      .describe(
        "Float extra text parsed by Android am without changing its spelling",
      ),
  }),
]);

const activityExtraCliKey = `${keyCharacter}{1,${MAX_ADB_KEY_LENGTH}}`;
const patternBody = (pattern: RegExp): string => pattern.source.slice(1, -1);
const activityExtraCliPattern = (
  type: z.output<typeof activityExtraSchema>["type"],
  value: string,
) =>
  new RegExp(
    `^${type}:${activityExtraCliKey}:(?=[^\\x00]{0,${MAX_ADB_ACTIVITY_EXTRA_VALUE_LENGTH}}$)(?:${value})$`,
    "u",
  );

export const activityExtraCliEntrySchema = z
  .union([
    z.string().regex(activityExtraCliPattern("string", String.raw`[^\x00]*`)),
    z
      .string()
      .regex(
        activityExtraCliPattern(
          "boolean",
          patternBody(activityExtraBooleanPattern),
        ),
      ),
    z
      .string()
      .regex(
        activityExtraCliPattern(
          "int",
          patternBody(javaDecimalExtraValuePattern),
        ),
      ),
    z
      .string()
      .regex(
        activityExtraCliPattern(
          "long",
          patternBody(javaDecimalExtraValuePattern),
        ),
      ),
    z
      .string()
      .regex(
        activityExtraCliPattern("float", patternBody(javaFloatValuePattern)),
      ),
  ])
  .pipe(
    z.preprocess((entry: string) => {
      const typeEnd = entry.indexOf(":");
      const keyEnd = entry.indexOf(":", typeEnd + 1);
      return {
        type: entry.slice(0, typeEnd),
        key: entry.slice(typeEnd + 1, keyEnd),
        value: entry.slice(keyEnd + 1),
      };
    }, activityExtraSchema),
  );

const listingPagingFields = {
  limit: z
    .int()
    .positive()
    .optional()
    .describe("Maximum number of entries to return; omit to return all"),
  offset: z
    .int()
    .nonnegative()
    .optional()
    .describe("Zero-based starting entry index; defaults to 0"),
} as const;

const deviceSerialInputDescription =
  "Device serial exactly as `adb devices` reports it";

export const adbInputSchemas = {
  ...adbUiInputSchemas,
  inspect_adb_client: z.strictObject({}),
  list_adb_devices: z.strictObject({}),
  inspect_adb_device: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
  }),
  list_adb_packages: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    scope: z
      .enum(["all", "third_party", "system"])
      .default("all")
      .describe(
        "Package scope: all packages, third-party only (-3), or system only (-s)",
      ),
    ...listingPagingFields,
  }),
  pull_adb_package: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    package: packageNameSchema.describe(
      "Installed package name whose APK set is pulled",
    ),
    output_directory: localPathStringSchema.describe(
      "Local directory for the pulled APK set; REA creates a package-named subdirectory inside it",
    ),
  }),
  read_adb_logcat: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    count: z
      .int()
      .min(1)
      .max(10_000)
      .default(500)
      .describe("Number of most recent lines to read (logcat -d -t)"),
    buffer: z
      .enum(["main", "system", "radio", "events", "crash"])
      .default("main")
      .describe("Log buffer to read (logcat -b)"),
    pid: z
      .int()
      .positive()
      .optional()
      .describe("Restrict to one process id (logcat --pid)"),
  }),
  inspect_adb_package: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    package: packageNameSchema.describe("Installed package to inspect"),
  }),
  pull_adb_file: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    device_path: z
      .string()
      .min(1)
      .regex(/^\/[^\x00]*$/u, "Device path must be absolute")
      .describe("Absolute device filesystem path to pull"),
    output_directory: localPathStringSchema.describe(
      "Local directory for the pulled file; must not already contain the file",
    ),
  }),
  push_adb_file: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    local_path: localPathStringSchema.describe(
      "Existing local regular file to push",
    ),
    device_path: z
      .string()
      .min(1)
      .regex(/^\/[^\x00]*$/u, "Device path must be absolute")
      .describe("Absolute destination path on the device"),
    overwrite: z
      .boolean()
      .default(false)
      .describe("Allow replacing an existing device file; refused by default"),
  }),
  capture_adb_screen: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    output_directory: localPathStringSchema.describe(
      "Local directory for the captured PNG; must not already contain it",
    ),
  }),
  list_adb_processes: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    ...listingPagingFields,
  }),
  list_adb_directory: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    device_path: z
      .string()
      .min(1)
      .regex(/^\/[^\x00]*$/u, "Device path must be absolute")
      .describe(
        "Absolute device directory path to list, including hidden children",
      ),
    ...listingPagingFields,
  }),
  list_adb_features: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    ...listingPagingFields,
  }),
  list_adb_services: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    ...listingPagingFields,
  }),
  inspect_adb_display: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
  }),
  inspect_adb_window: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
  }),
  read_adb_setting: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    namespace: z
      .enum(["system", "secure", "global"])
      .describe("Settings namespace to read"),
    key: keyStringSchema
      .regex(keyPattern, "Setting keys are restricted to identifiers")
      .describe("Setting key to read"),
  }),
  collect_adb_bugreport: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    output_directory: localPathStringSchema.describe(
      "Local directory for the bugreport archive; REA writes exactly one new zip into it",
    ),
  }),
  resolve_adb_packages: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    query: z
      .string()
      .min(2)
      .max(256)
      .describe(
        "Case-insensitive substring matched against installed package names (e.g. whatsapp)",
      ),
  }),
  install_adb_package: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    apk_path: localPathStringSchema.describe(
      "Existing local APK file to install",
    ),
    replace: z
      .boolean()
      .default(false)
      .describe(
        "Request replacement mode and keep existing app data if present (adb install -r); does not establish whether the app was already installed",
      ),
  }),
  uninstall_adb_package: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    package: packageNameSchema.describe("Installed package to uninstall"),
  }),
  start_adb_app: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    package: packageNameSchema.describe(
      "Installed package whose launcher activity is started",
    ),
  }),
  start_adb_activity: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    action: z
      .string()
      .min(1)
      .max(256)
      .regex(
        IDENTIFIER_PATTERN,
        "Intent action must be a dotted identifier such as android.intent.action.VIEW",
      )
      .describe("Intent action to start"),
    data_uri: z
      .string()
      .min(1)
      .max(2048)
      .regex(/^[^\x00\s]+$/u, "Data URI cannot contain whitespace or NUL")
      .optional()
      .describe("Intent data URI (-d)"),
    component: z
      .string()
      .min(1)
      .max(512)
      .regex(ADB_COMPONENT_PATTERN, "Component must be package/activity form")
      .optional()
      .describe("Explicit component to start (-n)"),
    extras: z
      .array(activityExtraSchema)
      .max(MAX_ADB_ACTIVITY_EXTRAS)
      .default([])
      .describe("Typed intent extras (--es/--ez/--ei/--el/--ef)"),
  }),
  stop_adb_app: z.strictObject({
    serial: deviceSerialSchema.describe(deviceSerialInputDescription),
    package: packageNameSchema.describe(
      "Package whose processes are force-stopped",
    ),
  }),
} as const;

export type AdbOperation = keyof typeof adbInputSchemas;
export type AdbRequest =
  | AdbUiRequest
  | {
      [Name in Exclude<AdbOperation, AdbUiOperation>]: {
        operation: Name;
        input: z.infer<(typeof adbInputSchemas)[Name]>;
      };
    }[Exclude<AdbOperation, AdbUiOperation>];

export const adbRequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("inspect_adb_ui"),
    input: adbInputSchemas.inspect_adb_ui,
  }),
  z.strictObject({
    operation: z.literal("find_adb_ui_elements"),
    input: adbInputSchemas.find_adb_ui_elements,
  }),
  z.strictObject({
    operation: z.literal("wait_for_adb_ui"),
    input: adbInputSchemas.wait_for_adb_ui,
  }),
  z.strictObject({
    operation: z.literal("perform_adb_ui_action"),
    input: adbInputSchemas.perform_adb_ui_action,
  }),
  z.strictObject({
    operation: z.literal("inspect_adb_client"),
    input: adbInputSchemas.inspect_adb_client,
  }),
  z.strictObject({
    operation: z.literal("list_adb_devices"),
    input: adbInputSchemas.list_adb_devices,
  }),
  z.strictObject({
    operation: z.literal("inspect_adb_device"),
    input: adbInputSchemas.inspect_adb_device,
  }),
  z.strictObject({
    operation: z.literal("list_adb_packages"),
    input: adbInputSchemas.list_adb_packages,
  }),
  z.strictObject({
    operation: z.literal("pull_adb_package"),
    input: adbInputSchemas.pull_adb_package,
  }),
  z.strictObject({
    operation: z.literal("read_adb_logcat"),
    input: adbInputSchemas.read_adb_logcat,
  }),
  z.strictObject({
    operation: z.literal("inspect_adb_package"),
    input: adbInputSchemas.inspect_adb_package,
  }),
  z.strictObject({
    operation: z.literal("pull_adb_file"),
    input: adbInputSchemas.pull_adb_file,
  }),
  z.strictObject({
    operation: z.literal("push_adb_file"),
    input: adbInputSchemas.push_adb_file,
  }),
  z.strictObject({
    operation: z.literal("capture_adb_screen"),
    input: adbInputSchemas.capture_adb_screen,
  }),
  z.strictObject({
    operation: z.literal("list_adb_processes"),
    input: adbInputSchemas.list_adb_processes,
  }),
  z.strictObject({
    operation: z.literal("list_adb_directory"),
    input: adbInputSchemas.list_adb_directory,
  }),
  z.strictObject({
    operation: z.literal("list_adb_features"),
    input: adbInputSchemas.list_adb_features,
  }),
  z.strictObject({
    operation: z.literal("list_adb_services"),
    input: adbInputSchemas.list_adb_services,
  }),
  z.strictObject({
    operation: z.literal("inspect_adb_display"),
    input: adbInputSchemas.inspect_adb_display,
  }),
  z.strictObject({
    operation: z.literal("inspect_adb_window"),
    input: adbInputSchemas.inspect_adb_window,
  }),
  z.strictObject({
    operation: z.literal("read_adb_setting"),
    input: adbInputSchemas.read_adb_setting,
  }),
  z.strictObject({
    operation: z.literal("collect_adb_bugreport"),
    input: adbInputSchemas.collect_adb_bugreport,
  }),
  z.strictObject({
    operation: z.literal("resolve_adb_packages"),
    input: adbInputSchemas.resolve_adb_packages,
  }),
  z.strictObject({
    operation: z.literal("install_adb_package"),
    input: adbInputSchemas.install_adb_package,
  }),
  z.strictObject({
    operation: z.literal("uninstall_adb_package"),
    input: adbInputSchemas.uninstall_adb_package,
  }),
  z.strictObject({
    operation: z.literal("start_adb_app"),
    input: adbInputSchemas.start_adb_app,
  }),
  z.strictObject({
    operation: z.literal("start_adb_activity"),
    input: adbInputSchemas.start_adb_activity,
  }),
  z.strictObject({
    operation: z.literal("stop_adb_app"),
    input: adbInputSchemas.stop_adb_app,
  }),
]);

export const adbDeviceObservationSchema = z.strictObject({
  serial: z.string().min(1).nullable(),
  state: adbDeviceStateSchema,
  transport: z.enum(["usb", "tcp", "unknown"]),
  product: z.string().nullable(),
  model: z.string().nullable(),
  device: z.string().nullable(),
  transport_identity: adbTransportIdentitySchema,
  kind: z.enum(["emulator", "physical", "unknown"]),
  kind_basis: z.enum(["emulator_serial_prefix", "usb_transport", "none"]),
});

export type AdbDeviceObservation = z.output<typeof adbDeviceObservationSchema>;

export const adbDeviceListObservationSchema = z.strictObject({
  client,
  devices: z.array(adbDeviceObservationSchema),
  may_have_started_adb_server: z.boolean(),
});

const device = adbDeviceObservationSchema
  .omit({ transport_identity: true })
  .extend({
    transport_id: z
      .int()
      .positive()
      .nullable()
      .describe(
        "Exact numeric projection when safely representable; otherwise null. transport_id_text retains the full reported identity.",
      ),
    transport_id_text: adbTransportIdSchema
      .nullable()
      .describe(
        "Canonical positive unsigned 64-bit transport ID as decimal text; null when invalid or not reported.",
      ),
    transport_id_status: z.enum(["reported", "not_reported", "invalid"]),
  });

const pulledArtifact = z.strictObject({
  device_path: z.string().min(1),
  file_name: z.string().min(1),
  local_path: z.string().min(1),
  bytes: z.int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  role: z.enum(["base", "split", "unknown"]),
  role_basis: z.literal("file_name"),
});

const pullFailure = z.strictObject({
  device_path: z.string().min(1).nullable(),
  stage: z.enum(["resolve_paths", "pull", "digest"]),
  message: z.string().min(1),
});

export const adbWindowFocusContextSchema = z.strictObject({
  scope: z.enum(["display", "unscoped"]),
  display_id: z.string().nullable(),
  header_line: z.string().nullable(),
  declarations: z.array(
    z.strictObject({
      field: z.enum(["mCurrentFocus", "mFocusedApp"]),
      value: z.string().nullable(),
      raw_line: z.string().min(1),
    }),
  ),
});
export type AdbWindowFocusContext = z.infer<typeof adbWindowFocusContextSchema>;

const displayNumericReason = z.enum([
  "invalid_format",
  "unsafe_integer",
  "nonpositive",
]);
const displayNumericIssue = z.discriminatedUnion("command", [
  z.strictObject({
    command: z.literal("wm size"),
    field: z.enum(["physical_size", "override_size"]),
    reason: displayNumericReason,
    raw_line: z.string().min(1),
  }),
  z.strictObject({
    command: z.literal("wm density"),
    field: z.enum(["physical_density", "override_density"]),
    reason: displayNumericReason,
    raw_line: z.string().min(1),
  }),
]);

export const adbDisplayNumericIssuesSchema = z.strictObject({
  sample: z.array(displayNumericIssue),
  total: z.int().nonnegative(),
});
export type AdbDisplayNumericIssues = z.infer<
  typeof adbDisplayNumericIssuesSchema
>;

export const adbPackageNumericIssuesSchema = z.strictObject({
  sample: z.array(
    z.discriminatedUnion("field", [
      z.strictObject({
        command: z.literal("dumpsys package"),
        field: z.literal("user_id"),
        reason: z.enum(["invalid_format", "unsafe_integer"]),
        raw_line: z.string().min(1),
      }),
      z.strictObject({
        command: z.literal("dumpsys package"),
        field: z.literal("version_code"),
        reason: z.literal("invalid_format"),
        raw_line: z.string().min(1),
      }),
    ]),
  ),
  total: z.int().nonnegative(),
});
export type AdbPackageNumericIssues = z.infer<
  typeof adbPackageNumericIssuesSchema
>;

export const adbListingPageSchema = z.strictObject({
  offset: z.int().nonnegative(),
  limit: z.int().positive().nullable(),
  returned: z.int().nonnegative(),
  total: z.int().nonnegative(),
  next_offset: z.int().nonnegative().nullable(),
});
export type AdbListingPage = z.output<typeof adbListingPageSchema>;

const adbListingResult = <Shape extends z.ZodRawShape>(fields: Shape) =>
  z.strictObject({
    client,
    serial: z.string().min(1),
    ...fields,
    unparsed_lines: z.array(z.string().min(1)),
    page: adbListingPageSchema,
    coverage: knownCoverageStatusSchema,
  });

export const adbResultSchemas = {
  ...adbUiResultSchemas,
  inspect_adb_client: z.strictObject({
    client,
    contacted_adb_server: z.literal(false),
  }),
  list_adb_devices: z.strictObject({
    client,
    devices: z.array(device),
    may_have_started_adb_server: z.boolean(),
  }),
  inspect_adb_device: z.strictObject({
    client,
    serial: z.string().min(1),
    properties: z.array(
      z.strictObject({ name: z.string().min(1), value: z.string() }),
    ),
    property_count: z.int().nonnegative(),
    emulator_observed: z.boolean().nullable(),
  }),
  list_adb_packages: adbListingResult({
    scope: z.enum(["all", "third_party", "system"]),
    packages: z.array(
      z.strictObject({
        package_name: packageNameSchema,
        base_apk_device_path: z.string().min(1),
      }),
    ),
  }),
  pull_adb_package: z.strictObject({
    client,
    serial: z.string().min(1),
    package_name: packageNameSchema,
    output_directory: z.string().min(1),
    artifacts: z.array(pulledArtifact),
    failures: z.array(pullFailure),
    coverage: knownCoverageStatusSchema,
  }),
  read_adb_logcat: z.strictObject({
    client,
    serial: z.string().min(1),
    count: z.int().positive(),
    buffer: z.enum(["main", "system", "radio", "events", "crash"]),
    pid: z.int().positive().nullable(),
    lines: z.array(z.string()),
    total_bytes: z.int().nonnegative(),
    coverage: knownCoverageStatusSchema,
  }),
  inspect_adb_package: z.strictObject({
    client,
    serial: z.string().min(1),
    package_name: packageNameSchema,
    version_name: z.string().nullable(),
    version_code: z
      .string()
      .regex(/^-?\d+$/u)
      .nullable()
      .describe(
        "Long version code exactly as dumpsys package prints it; may exceed the JSON safe-integer range",
      ),
    first_install_time: z.string().nullable(),
    last_update_time: z.string().nullable(),
    installer_package_name: z.string().nullable(),
    user_id: z.int().nonnegative().nullable(),
    pkg_flags: z.string().nullable(),
    requested_permissions_count: z.int().nonnegative().nullable(),
    numeric_issues: adbPackageNumericIssuesSchema,
    coverage: knownCoverageStatusSchema,
  }),
  pull_adb_file: z.strictObject({
    client,
    serial: z.string().min(1),
    device_path: z.string().min(1),
    local_path: z.string().min(1),
    bytes: z.int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  push_adb_file: z.strictObject({
    client,
    serial: z.string().min(1),
    local_path: z.string().min(1),
    device_path: z.string().min(1),
    bytes: z.int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    device_sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .nullable(),
    overwritten: z.boolean(),
    device_digest_source: z.enum(["device_sha256sum", "unavailable"]),
  }),
  capture_adb_screen: z.strictObject({
    client,
    serial: z.string().min(1),
    local_path: z.string().min(1),
    bytes: z.int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    width: z.int().positive().nullable(),
    height: z.int().positive().nullable(),
  }),
  list_adb_processes: adbListingResult({
    columns: z.string().nullable(),
    processes: z.array(
      z.strictObject({
        user: z.string(),
        pid: z.int().nonnegative(),
        ppid: z.int().nullable(),
        rss: z.int().nullable(),
        state: z.string().nullable(),
        name: z.string(),
      }),
    ),
  }),
  list_adb_directory: adbListingResult({
    device_path: z.string().min(1),
    entries: z.array(
      z.strictObject({
        name: z.string().min(1),
        kind: z.enum(["directory", "file", "symlink", "other"]),
        permissions: z.string().nullable(),
        owner: z.string().nullable(),
        group: z.string().nullable(),
        bytes: z.int().nullable(),
        date: z.string().nullable(),
        link_target: z.string().nullable(),
      }),
    ),
  }),
  list_adb_features: adbListingResult({
    features: z.array(
      z.strictObject({
        name: z.string().min(1),
        version: z.int().nullable(),
      }),
    ),
  }),
  list_adb_services: adbListingResult({
    services: z.array(
      z.strictObject({
        name: z.string().min(1),
        interface: z.string().nullable(),
      }),
    ),
  }),
  inspect_adb_display: z.strictObject({
    client,
    serial: z.string().min(1),
    physical_size: z.strictObject({
      width: z.int().positive(),
      height: z.int().positive(),
    }),
    override_size: z
      .strictObject({
        width: z.int().positive(),
        height: z.int().positive(),
      })
      .nullable(),
    physical_density: z.int().positive().nullable(),
    override_density: z.int().positive().nullable(),
    numeric_issues: adbDisplayNumericIssuesSchema,
    coverage: knownCoverageStatusSchema,
  }),
  inspect_adb_window: z.strictObject({
    client,
    serial: z.string().min(1),
    source_section: z.enum(["windows", "displays"]),
    focus_contexts: z.array(adbWindowFocusContextSchema),
    focus_summary: z.enum(["single_context", "ambiguous", "unavailable"]),
    focused_window: z.string().nullable(),
    focused_app: z.string().nullable(),
    observed_lines: z.array(z.string().min(1)),
  }),
  read_adb_setting: z.strictObject({
    client,
    serial: z.string().min(1),
    namespace: z.enum(["system", "secure", "global"]),
    key: z.string().min(1),
    value: z.string().nullable(),
    device_reported_null: z.boolean(),
  }),
  collect_adb_bugreport: z.strictObject({
    client,
    serial: z.string().min(1),
    local_path: z.string().min(1),
    bytes: z.int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    adb_reported_path: z.string().nullable(),
  }),
  resolve_adb_packages: z.strictObject({
    client,
    serial: z.string().min(1),
    query: z.string().min(1),
    matches: z.array(
      z.strictObject({
        package_name: packageNameSchema,
        base_apk_device_path: z.string().min(1),
      }),
    ),
    exact_match: z.boolean(),
    unparsed_lines: z.array(z.string().min(1)),
    coverage: knownCoverageStatusSchema,
  }),
  install_adb_package: z.strictObject({
    client,
    serial: z.string().min(1),
    apk_path: z.string().min(1),
    bytes: z.int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    replace_requested: z.boolean(),
    replaced: z.boolean().nullable(),
  }),
  uninstall_adb_package: z.strictObject({
    client,
    serial: z.string().min(1),
    package_name: packageNameSchema,
  }),
  start_adb_app: z.strictObject({
    client,
    serial: z.string().min(1),
    package_name: packageNameSchema,
    component: z.string().min(1),
    started_activity: z.string().nullable(),
    reported_activity: z.string().nullable().optional(),
    reported_status: z.string().nullable().optional(),
  }),
  start_adb_activity: z.strictObject({
    client,
    serial: z.string().min(1),
    action: z.string().min(1),
    data_uri: z.string().nullable(),
    component: z.string().nullable(),
    extras: z.array(
      z.strictObject({
        key: z.string().min(1),
        type: z.enum(["string", "boolean", "int", "long", "float"]),
        value: z.string(),
      }),
    ),
    started_activity: z.string().nullable(),
    reported_activity: z.string().nullable().optional(),
    reported_status: z.string().nullable().optional(),
  }),
  stop_adb_app: z.strictObject({
    client,
    serial: z.string().min(1),
    package_name: packageNameSchema,
  }),
} as const;

export const adbDisplayPartialObservationSchema = z.strictObject({
  provider_id: z.literal("adb"),
  operation: z.literal("inspect_adb_display"),
  reason: z.enum(["physical_size_absent", "physical_size_malformed"]),
  result: adbResultSchemas.inspect_adb_display.extend({
    physical_size: z.null(),
    coverage: z.literal("partial"),
  }),
});
export type AdbDisplayPartialObservation = z.infer<
  typeof adbDisplayPartialObservationSchema
>;

export type AdbWindowFocusObservation = Omit<
  z.infer<typeof adbResultSchemas.inspect_adb_window>,
  "client" | "serial" | "source_section"
>;

export type AdbActivityStartPartialObservation =
  | {
      readonly provider_id: "adb";
      readonly operation: "start_adb_app";
      readonly result: z.infer<typeof adbResultSchemas.start_adb_app>;
    }
  | {
      readonly provider_id: "adb";
      readonly operation: "start_adb_activity";
      readonly result: z.infer<typeof adbResultSchemas.start_adb_activity>;
    };

export type AdbPackagePullPartialObservation = {
  readonly provider_id: "adb";
  readonly operation: "pull_adb_package";
  readonly result: z.infer<typeof adbResultSchemas.pull_adb_package> & {
    readonly device_paths?: readonly string[];
  };
};

export type AdbAcquiredFilePartialObservation =
  | {
      readonly provider_id: "adb";
      readonly operation: "pull_adb_file";
      readonly result:
        | {
            readonly client: z.infer<
              typeof adbResultSchemas.pull_adb_file
            >["client"];
            readonly serial: string;
            readonly local_path: string;
            readonly device_path: string;
            readonly digest_status: "unknown";
            readonly transfer_status?: "unconfirmed";
          }
        | z.infer<typeof adbResultSchemas.pull_adb_file>;
    }
  | {
      readonly provider_id: "adb";
      readonly operation: "collect_adb_bugreport";
      readonly result:
        | z.infer<typeof adbResultSchemas.collect_adb_bugreport>
        | {
            readonly client: z.infer<
              typeof adbResultSchemas.collect_adb_bugreport
            >["client"];
            readonly serial: string;
            readonly local_path: string;
            readonly adb_reported_path: string;
            readonly digest_status: "unknown";
          };
    };
