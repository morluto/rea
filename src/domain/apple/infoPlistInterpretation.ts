import { posix } from "node:path";
import { z } from "zod";
import { jsonValueSchema, type JsonValue } from "../jsonValue.js";
import {
  plistDictionary,
  type PlistWrappedScalars,
} from "./plistSourceKind.js";

const PLATFORMS = [
  "freebsd",
  "hpux",
  "iphoneos",
  "linux",
  "macos",
  "solaris",
  "tvos",
  "visionos",
  "watchos",
  "windows",
] as const;
const DEVICES = [
  "appletv",
  "applevision",
  "applewatch",
  "iphone",
  "ipad",
  "mac",
] as const;
const platformSchema = z.enum(PLATFORMS);
const deviceSchema = z.enum(DEVICES);
const qualifiersSchema = z.strictObject({
  platform: platformSchema.nullable(),
  device: deviceSchema.nullable(),
});

const ROLE_VALUES = new Set([
  "Editor",
  "Viewer",
  "Shell",
  "QLGenerator",
  "None",
]);
const HANDLER_RANK_VALUES = new Set(["Owner", "Default", "Alternate", "None"]);
const TLS_VERSIONS = new Set(["TLSv1.0", "TLSv1.1", "TLSv1.2", "TLSv1.3"]);
const BACKGROUND_MODES = new Set([
  "audio",
  "bluetooth-central",
  "bluetooth-peripheral",
  "external-accessory",
  "fetch",
  "location",
  "nearby-interaction",
  "network-authentication",
  "newsstand-content",
  "processing",
  "push-to-talk",
  "remote-notification",
  "screen-capture",
  "voip",
]);
const EXTENSION_POINTS = new Set([
  "com.apple.AppSSO.idp-extension",
  "com.apple.AudioUnit-UI",
  "com.apple.FinderSync",
  "com.apple.Safari.content-blocker",
  "com.apple.Safari.extension",
  "com.apple.authentication-services-account-authentication-modification-ui",
  "com.apple.authentication-services-credential-provider-ui",
  "com.apple.broadcast-services-setupui",
  "com.apple.broadcast-services-upload",
  "com.apple.callkit.call-directory",
  "com.apple.classkit.context-provider",
  "com.apple.ctk-tokens",
  "com.apple.dt.Xcode.extension.source-editor",
  "com.apple.fileprovider-actionsui",
  "com.apple.fileprovider-nonui",
  "com.apple.identitylookup.classification-ui",
  "com.apple.identitylookup.message-filter",
  "com.apple.intents-service",
  "com.apple.intents-ui-service",
  "com.apple.keyboard-service",
  "com.apple.message-payload-provider",
  "com.apple.networkextension.app-proxy",
  "com.apple.photo-editing",
  "com.apple.photo-project",
  "com.apple.quicklook.preview",
  "com.apple.quicklook.thumbnail",
  "com.apple.services",
  "com.apple.share-services",
  "com.apple.spotlight.index",
  "com.apple.tv-top-shelf",
  "com.apple.ui-services",
  "com.apple.usernotifications.content-extension",
  "com.apple.usernotifications.service",
  "com.apple.widgetkit-extension",
]);

const USAGE_RESOURCES: Readonly<Record<string, string>> = {
  NSBluetoothAlwaysUsageDescription: "Bluetooth",
  NSBluetoothPeripheralUsageDescription: "Bluetooth",
  NSCalendarsFullAccessUsageDescription: "Calendar and reminders",
  NSCalendarsWriteOnlyAccessUsageDescription: "Calendar and reminders",
  NSRemindersFullAccessUsageDescription: "Calendar and reminders",
  NSAudioCaptureUsageDescription: "Camera and sound",
  NSCameraUsageDescription: "Camera and sound",
  NSMainCameraUsageDescription: "Camera and sound",
  NSMicrophoneUsageDescription: "Camera and sound",
  NSContactsUsageDescription: "Contacts",
  NSFaceIDUsageDescription: "Face ID",
  NSDesktopFolderUsageDescription: "Files and folders",
  NSDocumentsFolderUsageDescription: "Files and folders",
  NSDownloadsFolderUsageDescription: "Files and folders",
  NSNetworkVolumesUsageDescription: "Files and folders",
  NSRemovableVolumesUsageDescription: "Files and folders",
  NSFileProviderDomainUsageDescription: "Files and folders",
  NSFileProviderPresenceUsageDescription: "Files and folders",
  NSGKFriendListUsageDescription: "Game Center",
  NSHealthClinicalHealthRecordsShareUsageDescription: "Health",
  NSHealthShareUsageDescription: "Health",
  NSHealthUpdateUsageDescription: "Health",
  NSHomeKitUsageDescription: "Home",
  NSLocationAlwaysAndWhenInUseUsageDescription: "Location",
  NSLocationUsageDescription: "Location",
  NSLocationWhenInUseUsageDescription: "Location",
  NSLocationAlwaysUsageDescription: "Location",
  NSAppleMusicUsageDescription: "MediaPlayer",
  NSCriticalMessagingUsageDescription: "Messages",
  NSMotionUsageDescription: "Motion",
  NSFallDetectionUsageDescription: "Motion",
  NSLocalNetworkUsageDescription: "Networking",
  NSNearbyInteractionUsageDescription: "Networking",
  NSNearbyInteractionAllowOnceUsageDescription: "Networking",
  NFCReaderUsageDescription: "NFC",
  NSPhotoLibraryAddUsageDescription: "Photos",
  NSPhotoLibraryUsageDescription: "Photos",
  NSAppBundlesUsageDescription: "Security",
  NSAppDataUsageDescription: "Security",
  NSUserTrackingUsageDescription: "Security",
  NSUserTrackingMarkdownUsageDescription: "Security",
  NSAppleEventsUsageDescription: "Security",
  NSSystemAdministrationUsageDescription: "Security",
  NSSensorKitUsageDescription: "Sensors",
  NSSiriUsageDescription: "Siri",
  NSSpeechRecognitionUsageDescription: "Speech",
  NSSystemExtensionUsageDescription: "System Extensions",
  OSBundleUsageDescription: "System Extensions",
  NSVideoSubscriberAccountUsageDescription: "TV",
  NSWorldSensingUsageDescription: "Vision",
  NSHandsTrackingUsageDescription: "Vision",
  NSAccessoryTrackingUsageDescription: "Vision",
  NSFinancialDataUsageDescription: "Wallet",
  NSIdentityUsageDescription: "Wallet",
  NSCalendarsUsageDescription: "Calendar and reminders (deprecated key)",
  NSEnterpriseMCAMUsageDescription: "Deprecated key",
  NSRemindersUsageDescription: "Calendar and reminders (deprecated key)",
};

const USAGE_DESCRIPTION_KEY = /^[A-Za-z0-9]+UsageDescription$/u;

const COVERED_KEY_FAMILIES = [
  "CFBundleURLTypes",
  "LSApplicationQueriesSchemes",
  "CFBundleDocumentTypes",
  "UTExportedTypeDeclarations",
  "UTImportedTypeDeclarations",
  "NSUserActivityTypes",
  "NSServices",
  "NSExtension",
  "UIBackgroundModes",
  "BGTaskSchedulerPermittedIdentifiers",
  "NS*UsageDescription",
  "NSAppTransportSecurity",
] as const;

const LIMITATIONS = [
  "Declarations only: this section reports Info.plist declarations, not observed handlers, granted permissions, or network behavior.",
  "App Transport Security applies to URL Loading System connections and is disabled for apps linked against an SDK older than iOS 9.0 or macOS 10.11, which a plist cannot establish.",
  "Localized string overrides from InfoPlist.strings or string catalogs are not merged; strings are reported as written in this plist.",
  "REA does not select a platform- or device-qualified variant to apply at run time.",
  "Extension point values are marked listed or not listed on Apple's key reference page; that page is not a complete registry and an unlisted value is not invalid.",
];

const ATS_GLOBAL_KEYS = [
  "NSAllowsArbitraryLoads",
  "NSAllowsArbitraryLoadsForMedia",
  "NSAllowsArbitraryLoadsInWebContent",
  "NSAllowsLocalNetworking",
] as const;
const ATS_OVERRIDE_GLOBAL_KEYS = [
  "NSAllowsArbitraryLoadsForMedia",
  "NSAllowsArbitraryLoadsInWebContent",
  "NSAllowsLocalNetworking",
] as const;

const statusSchema = z.enum([
  "documented",
  "outside_documented_values",
  "listed_on_apple_key_page",
  "not_listed_on_apple_key_page",
  "listed_in_protected_resources",
  "not_listed_in_protected_resources",
]);

const factSchema = z.strictObject({
  value: jsonValueSchema,
  source_key: z.string(),
  source_path: z.string().min(1),
  apple_key: z.string().min(1),
  meaning: z.string().min(1),
  defaulted: z.boolean(),
  status: statusSchema.optional(),
});

const malformedSchema = z.strictObject({
  source_key: z.string(),
  source_path: z.string().min(1),
  apple_key: z.string().min(1),
  meaning: z.string().min(1),
  raw_value: jsonValueSchema,
  reason: z.string().min(1),
});
type Malformed = z.infer<typeof malformedSchema>;

const undocumentedSchema = z.strictObject({
  key: z.string(),
  value: jsonValueSchema,
  source_path: z.string().min(1),
});
type Undocumented = z.infer<typeof undocumentedSchema>;

const variantSchema = <D extends z.ZodTypeAny>(declarations: D) =>
  z.strictObject({
    source_key: z.string().min(1),
    source_path: z.string().min(1),
    qualifiers: qualifiersSchema,
    status: z.enum(["not_declared", "declared", "malformed"]),
    reason: z.string().min(1).optional(),
    raw_value: jsonValueSchema.optional(),
    declarations,
    malformed: z.array(malformedSchema),
    undocumented: z.array(undocumentedSchema),
  });

const familySchema = <D extends z.ZodTypeAny>(declarations: D) =>
  z.strictObject({
    apple_key: z.string().min(1),
    meaning: z.string().min(1),
    precedence_notes: z.array(z.string()),
    variants: z.array(variantSchema(declarations)),
  });

const urlTypeItemSchema = z.strictObject({
  source_key: z.string().min(1),
  source_path: z.string().min(1),
  apple_key: z.string().min(1),
  meaning: z.string().min(1),
  name: factSchema.optional(),
  role: factSchema.optional(),
  schemes: z.array(factSchema).optional(),
});

const documentTypeItemSchema = z.strictObject({
  source_key: z.string().min(1),
  source_path: z.string().min(1),
  apple_key: z.string().min(1),
  meaning: z.string().min(1),
  name: factSchema.optional(),
  content_types: z.array(factSchema).optional(),
  role: factSchema.optional(),
  document_class: factSchema.optional(),
  handler_rank: factSchema.optional(),
});

const typeDeclarationItemSchema = z.strictObject({
  source_key: z.string().min(1),
  source_path: z.string().min(1),
  apple_key: z.string().min(1),
  meaning: z.string().min(1),
  identifier: factSchema.optional(),
  conformances: z.array(factSchema).optional(),
  tags: z
    .array(
      z.strictObject({
        tag_class: z.string(),
        source_path: z.string().min(1),
        values: z.array(factSchema),
      }),
    )
    .optional(),
});

const serviceItemSchema = z.strictObject({
  source_key: z.string().min(1),
  source_path: z.string().min(1),
  apple_key: z.string().min(1),
  meaning: z.string().min(1),
  menu_item: factSchema.optional(),
  message: factSchema.optional(),
  port_name: factSchema.optional(),
  send_types: z.array(factSchema).optional(),
  return_types: z.array(factSchema).optional(),
  key_equivalent: factSchema.optional(),
  timeout_ms: factSchema.optional(),
  user_data: factSchema.optional(),
});

const extensionItemSchema = z.strictObject({
  source_key: z.string().min(1),
  source_path: z.string().min(1),
  apple_key: z.string().min(1),
  meaning: z.string().min(1),
  extension_point_identifier: factSchema.optional(),
});

const atsGlobalsSchema = z.strictObject({
  arbitrary_loads: factSchema.nullable(),
  arbitrary_loads_for_media: factSchema.nullable(),
  arbitrary_loads_in_web_content: factSchema.nullable(),
  local_networking: factSchema.nullable(),
});
const atsRuleSchema = z.strictObject({
  platform_range: z.string().min(1),
  effective_arbitrary_loads: z.enum(["YES", "NO", "unknown"]),
  rule: z.string().min(1),
  governing_keys: z.array(z.string().min(1)),
  ignored_keys: z.array(z.string().min(1)),
});
const exceptionDomainSchema = z.strictObject({
  domain: z.string(),
  source_path: z.string().min(1),
  meaning: z.string().min(1),
  status: z.enum(["declared", "malformed"]),
  reason: z.string().min(1).optional(),
  raw_value: jsonValueSchema.optional(),
  statement: z.string().min(1),
  global_keys_ignored: z.literal(true),
  includes_subdomains: factSchema.optional(),
  allows_insecure_http_loads: factSchema.optional(),
  minimum_tls_version: factSchema.optional(),
  requires_forward_secrecy: factSchema.optional(),
  requires_certificate_transparency: factSchema.optional(),
});
const pinnedIdentitySchema = z.strictObject({
  source_key: z.string().min(1),
  source_path: z.string().min(1),
  apple_key: z.literal("SPKI-SHA256-BASE64"),
  meaning: z.string().min(1),
  spki_sha256_base64: factSchema,
});
const pinCategoryStatusSchema = z.enum([
  "not_declared",
  "declared",
  "malformed",
  "unknown",
]);
const pinnedDomainSchema = z.strictObject({
  domain: z.string(),
  source_path: z.string().min(1),
  meaning: z.string().min(1),
  status: z.enum(["declared", "malformed"]),
  reason: z.string().min(1).optional(),
  raw_value: jsonValueSchema.optional(),
  includes_subdomains: factSchema.optional(),
  ca_identities_status: pinCategoryStatusSchema,
  ca_identities: z.array(pinnedIdentitySchema),
  leaf_identities_status: pinCategoryStatusSchema,
  leaf_identities: z.array(pinnedIdentitySchema),
  requires_match_in_each_category: z.boolean().optional(),
  rule: z.string().min(1).optional(),
});
const atsItemSchema = z.strictObject({
  source_key: z.string().min(1),
  source_path: z.string().min(1),
  apple_key: z.string().min(1),
  meaning: z.string().min(1),
  globals: atsGlobalsSchema,
  arbitrary_load_rules: z.array(atsRuleSchema),
  exception_domains: z.array(exceptionDomainSchema),
  pinned_domains: z.array(pinnedDomainSchema),
});

const usageEntrySchema = z.strictObject({
  source_key: z.string().min(1),
  source_path: z.string().min(1),
  qualifiers: qualifiersSchema,
  apple_key: z.string().min(1),
  meaning: z.string().min(1),
  protected_resource: z.string().nullable(),
  key_status: z.enum([
    "listed_in_protected_resources",
    "not_listed_in_protected_resources",
  ]),
  status: z.enum(["declared", "malformed"]),
  reason: z.string().min(1).optional(),
  raw_value: jsonValueSchema.optional(),
  text: factSchema.optional(),
});
const usageDescriptionsSchema = z.strictObject({
  apple_key: z.literal("NS*UsageDescription"),
  meaning: z.string().min(1),
  status: z.enum(["declared", "not_declared"]),
  entries: z.array(usageEntrySchema),
});

const foldedKeySchema = z.strictObject({
  base_key: z.string().min(1),
  source_key: z.string().min(1),
  source_path: z.string().min(1),
  qualifiers: qualifiersSchema,
  interpreted: z.boolean(),
  value: jsonValueSchema,
});
const unrecognizedQualifierSchema = z.strictObject({
  source_key: z.string().min(1),
  source_path: z.string().min(1),
  base_key: z.string().min(1),
  qualifiers: z.strictObject({
    platform: z.string().nullable(),
    device: z.string().nullable(),
  }),
  reason: z.string().min(1),
  value: jsonValueSchema,
});

const entryPointsSchema = z.strictObject({
  url_types: familySchema(z.array(urlTypeItemSchema)),
  queried_schemes: familySchema(z.array(factSchema)),
  document_types: familySchema(z.array(documentTypeItemSchema)),
  exported_type_declarations: familySchema(z.array(typeDeclarationItemSchema)),
  imported_type_declarations: familySchema(z.array(typeDeclarationItemSchema)),
  user_activity_types: familySchema(z.array(factSchema)),
  services: familySchema(z.array(serviceItemSchema)),
  extension_point: familySchema(z.array(extensionItemSchema)),
});

const capabilitiesSchema = z.strictObject({
  background_modes: familySchema(z.array(factSchema)),
  background_tasks: familySchema(z.array(factSchema)),
  usage_descriptions: usageDescriptionsSchema,
});

const notAppliedSchema = z.strictObject({
  applied: z.literal(false),
  reason: z.string().min(1),
  covered_key_families: z.array(z.string().min(1)),
  limitations: z.array(z.string()),
});

const appliedSchema = z.strictObject({
  applied: z.literal(true),
  reason: z.null(),
  covered_key_families: z.array(z.string().min(1)),
  entry_points: entryPointsSchema,
  capabilities: capabilitiesSchema,
  app_transport_security: familySchema(z.array(atsItemSchema)),
  folded_keys: z.array(foldedKeySchema),
  unrecognized_qualifiers: z.array(unrecognizedQualifierSchema),
  limitations: z.array(z.string()),
});

export const infoPlistInterpretationSchema = z.union([
  notAppliedSchema,
  appliedSchema,
]);

export type InfoPlistInterpretation = z.infer<
  typeof infoPlistInterpretationSchema
>;

type EntryPoints = z.infer<typeof entryPointsSchema>;
type Capabilities = z.infer<typeof capabilitiesSchema>;
type AppliedResult = z.infer<typeof appliedSchema>;
type FamilyFor<T> = {
  [K in keyof EntryPoints["url_types"]]: K extends "variants"
    ? Array<
        Omit<EntryPoints["url_types"]["variants"][number], "declarations"> & {
          declarations: T[];
        }
      >
    : EntryPoints["url_types"][K];
};
type UrlTypeItem = z.infer<typeof urlTypeItemSchema>;
type DocumentTypeItem = z.infer<typeof documentTypeItemSchema>;
type TypeDeclarationItem = z.infer<typeof typeDeclarationItemSchema>;
type ServiceItem = z.infer<typeof serviceItemSchema>;
type ExtensionItem = z.infer<typeof extensionItemSchema>;
type AtsItem = z.infer<typeof atsItemSchema>;
type AtsRule = z.infer<typeof atsRuleSchema>;
type ExceptionDomain = z.infer<typeof exceptionDomainSchema>;
type PinnedDomain = z.infer<typeof pinnedDomainSchema>;
type PinnedIdentity = z.infer<typeof pinnedIdentitySchema>;
type UsageDescriptions = z.infer<typeof usageDescriptionsSchema>;
type UsageEntry = z.infer<typeof usageEntrySchema>;
type FoldedKey = z.infer<typeof foldedKeySchema>;
type UnrecognizedQualifier = z.infer<typeof unrecognizedQualifierSchema>;

type JsonRecord = Readonly<Record<string, JsonValue>>;
type Platform = (typeof PLATFORMS)[number];
type Device = (typeof DEVICES)[number];
type Qualifiers = {
  readonly platform: Platform | null;
  readonly device: Device | null;
};
type IssueSink = {
  readonly malformed: Malformed[];
  readonly undocumented: Undocumented[];
};
type Fact = z.infer<typeof factSchema>;

const ownValue = (record: JsonRecord, key: string): JsonValue | undefined =>
  Object.getOwnPropertyDescriptor(record, key)?.value;
const hasKey = (record: JsonRecord, key: string): boolean =>
  Object.getOwnPropertyDescriptor(record, key) !== undefined;
const childPath = (parent: string, key: string): string =>
  parent === "" ? key : `${parent}.${key}`;
const makeFact = (
  value: JsonValue,
  sourceKey: string,
  sourcePath: string,
  appleKey: string,
  meaning: string,
  options: {
    readonly defaulted?: boolean;
    readonly status?: z.infer<typeof statusSchema>;
  } = {},
): Fact => ({
  value,
  source_key: sourceKey,
  source_path: sourcePath,
  apple_key: appleKey,
  meaning,
  defaulted: options.defaulted ?? false,
  ...(options.status === undefined ? {} : { status: options.status }),
});

const addMalformed = (
  sink: IssueSink,
  sourceKey: string,
  sourcePath: string,
  appleKey: string,
  meaning: string,
  rawValue: JsonValue,
  reason: string,
): void => {
  sink.malformed.push({
    source_key: sourceKey,
    source_path: sourcePath,
    apple_key: appleKey,
    meaning,
    raw_value: rawValue,
    reason,
  });
};

const addUndocumented = (
  record: JsonRecord,
  itemPath: string,
  documented: ReadonlySet<string>,
  sink: IssueSink,
): void => {
  for (const key of Object.keys(record)) {
    if (documented.has(key)) continue;
    const value = ownValue(record, key);
    if (value === undefined) continue;
    sink.undocumented.push({
      key,
      value,
      source_path: childPath(itemPath, key),
    });
  }
};

const documentedKeys = (...keys: string[]): ReadonlySet<string> =>
  new Set(keys);

const URL_TYPE_KEYS = documentedKeys(
  "CFBundleTypeRole",
  "CFBundleURLIconFile",
  "CFBundleURLName",
  "CFBundleURLSchemes",
);
const DOCUMENT_TYPE_KEYS = documentedKeys(
  "CFBundleTypeIconFile",
  "CFBundleTypeName",
  "CFBundleTypeRole",
  "LSHandlerRank",
  "LSItemContentTypes",
  "LSTypeIsPackage",
  "NSDocumentClass",
  "NSExportableTypes",
);
const TYPE_DECLARATION_KEYS = documentedKeys(
  "UTTypeConformsTo",
  "UTTypeDescription",
  "UTTypeIconFile",
  "UTTypeIconFiles",
  "UTTypeIcons",
  "UTTypeIdentifier",
  "UTTypeReferenceURL",
  "UTTypeTagSpecification",
);
const SERVICE_KEYS = documentedKeys(
  "NSKeyEquivalent",
  "NSMenuItem",
  "NSMessage",
  "NSPortName",
  "NSReturnTypes",
  "NSSendTypes",
  "NSTimeout",
  "NSUserData",
);
const EXCEPTION_DOMAIN_KEYS = documentedKeys(
  "NSIncludesSubdomains",
  "NSExceptionAllowsInsecureHTTPLoads",
  "NSExceptionMinimumTLSVersion",
  "NSExceptionRequiresForwardSecrecy",
  "NSRequiresCertificateTransparency",
  "NSExceptionRequiresNIAPTLSPackageVersion",
);
const PINNED_DOMAIN_KEYS = documentedKeys(
  "NSIncludesSubdomains",
  "NSPinnedCAIdentities",
  "NSPinnedLeafIdentities",
);
const PINNED_IDENTITY_KEYS = documentedKeys("SPKI-SHA256-BASE64");
const ATS_DOCUMENTED_KEYS = documentedKeys(
  "NSAllowsArbitraryLoads",
  "NSAllowsArbitraryLoadsForMedia",
  "NSAllowsArbitraryLoadsInWebContent",
  "NSAllowsLocalNetworking",
  "NSExceptionDomains",
  "NSPinnedDomains",
);
const EXTENSION_KEYS = documentedKeys(
  "NSExtensionPointIdentifier",
  "NSExtensionPrincipalClass",
  "NSExtensionAttributes",
  "NSExtensionMainStoryboard",
  "NSExtensionOverridesHostUIAppearance",
  "NSExtensionActionWantsFullScreenPresentation",
  "NSExtensionActivationRule",
  "NSExtensionActivationDictionaryVersion",
  "NSExtensionActivationUsesStrictMatching",
  "NSExtensionJavaScriptPreprocessingFile",
  "NSExtensionServiceAllowsToolbarItem",
  "NSExtensionServiceRoleType",
  "NSExtensionServiceToolbarIconFile",
  "NSExtensionServiceToolbarPaletteLabel",
  "NSExtensionFileProviderDocumentGroup",
  "NSExtensionFileProviderActions",
  "NSExtensionFileProviderSupportsEnumeration",
  "SFSafariContentScript",
  "SFSafariContextMenu",
  "SFSafariStyleSheet",
  "SFSafariToolbarItem",
  "SFSafariWebsiteAccess",
);

interface FoldedEntry {
  readonly sourceKey: string;
  readonly baseKey: string;
  readonly qualifiers: Qualifiers;
  readonly value: JsonValue;
}
interface RootKey {
  readonly record: JsonRecord;
  readonly foldedByBase: ReadonlyMap<string, readonly FoldedEntry[]>;
  readonly invalidSuffixKeys: ReadonlySet<string>;
  readonly wrappedScalars?: PlistWrappedScalars;
}

const parseSuffixedKey = (
  key: string,
): {
  readonly baseKey: string;
  readonly platform: string | null;
  readonly device: string | null;
} | null => {
  let device: string | null = null;
  let beforeDevice = key;
  const tilde = key.lastIndexOf("~");
  if (tilde > 0) {
    const token = key.slice(tilde + 1);
    if (token.length === 0) return null;
    device = token;
    beforeDevice = key.slice(0, tilde);
  }
  let platform: string | null = null;
  let baseKey = beforeDevice;
  const dash = beforeDevice.lastIndexOf("-");
  if (dash > 0) {
    const token = beforeDevice.slice(dash + 1);
    if (token.length === 0) return null;
    platform = token;
    baseKey = beforeDevice.slice(0, dash);
  }
  if ((platform === null && device === null) || baseKey.length === 0)
    return null;
  return { baseKey, platform, device };
};

const isPlatform = (value: string): value is Platform =>
  (PLATFORMS as readonly string[]).includes(value);
const isDevice = (value: string): value is Device =>
  (DEVICES as readonly string[]).includes(value);

const MAX_INTERPRETATION_REPRESENTATION_BYTES = 16 * 1024 * 1024;
const REPRESENTATION_SCHEMA_COPIES = 2;
const REPRESENTATION_FIXED_BYTES = 64 * 1024;
const REPRESENTATION_VARIANT_BYTES = 1024;
const REPRESENTATION_FOLD_RECORD_BYTES = 1024;
const REPRESENTATION_RECORD_BYTES = 2048;
const REPRESENTATION_ARRAY_BYTES = 512;
const REPRESENTATION_SCALAR_BYTES = 512;
const REPRESENTATION_STRING_BYTES_PER_CHAR = 16;

const exceedsInterpretationRepresentation = (record: JsonRecord): boolean => {
  const limit =
    MAX_INTERPRETATION_REPRESENTATION_BYTES / REPRESENTATION_SCHEMA_COPIES;
  let spent = REPRESENTATION_FIXED_BYTES;
  const exceeded = (): boolean => spent > limit;
  const charge = (bytes: number): void => {
    spent += bytes;
  };
  const measureValue = (value: JsonValue): void => {
    if (exceeded()) return;
    if (typeof value === "string") {
      charge(
        REPRESENTATION_SCALAR_BYTES +
          value.length * REPRESENTATION_STRING_BYTES_PER_CHAR,
      );
      return;
    }
    if (Array.isArray(value)) {
      charge(REPRESENTATION_ARRAY_BYTES);
      for (const item of value) {
        if (exceeded()) return;
        measureValue(item);
      }
      return;
    }
    if (value !== null && typeof value === "object") {
      charge(REPRESENTATION_RECORD_BYTES);
      for (const key of Object.keys(value)) {
        if (exceeded()) return;
        charge(key.length * REPRESENTATION_STRING_BYTES_PER_CHAR);
        const child = ownValue(value as JsonRecord, key);
        if (child !== undefined) measureValue(child);
      }
      return;
    }
    charge(REPRESENTATION_SCALAR_BYTES);
  };
  for (const key of Object.keys(record)) {
    if (exceeded()) break;
    const value = ownValue(record, key);
    if (value === undefined) continue;
    const suffix = parseSuffixedKey(key);
    const baseKey = suffix?.baseKey ?? key;
    const validSuffix =
      suffix === null ||
      ((suffix.platform === null || isPlatform(suffix.platform)) &&
        (suffix.device === null || isDevice(suffix.device)));
    if (suffix !== null) {
      charge(REPRESENTATION_FOLD_RECORD_BYTES);
      measureValue(value);
      if (exceeded()) break;
    }
    if (!validSuffix) continue;
    const covered = (COVERED_KEY_FAMILIES as readonly string[]).includes(
      baseKey,
    );
    const usage = USAGE_DESCRIPTION_KEY.test(baseKey);
    if (!covered && !usage) continue;
    charge(REPRESENTATION_VARIANT_BYTES);
    measureValue(value);
    if (
      baseKey === "UTImportedTypeDeclarations" &&
      Array.isArray(value) &&
      !exceeded()
    ) {
      for (const item of value) {
        if (exceeded()) break;
        const entry = plistDictionary(item);
        if (entry === undefined) continue;
        const identifier = ownValue(entry, "UTTypeIdentifier");
        if (typeof identifier !== "string") continue;
        charge(
          REPRESENTATION_VARIANT_BYTES +
            identifier.length * REPRESENTATION_STRING_BYTES_PER_CHAR,
        );
      }
    }
  }
  return exceeded();
};

const collectRootKeys = (
  record: JsonRecord,
  wrappedScalars?: PlistWrappedScalars,
): RootKey => {
  const foldedByBase = new Map<string, FoldedEntry[]>();
  const invalidSuffixKeys = new Set<string>();
  for (const key of Object.keys(record)) {
    const suffix = parseSuffixedKey(key);
    if (suffix === null) continue;
    const value = ownValue(record, key);
    if (value === undefined) continue;
    const valid =
      (suffix.platform === null || isPlatform(suffix.platform)) &&
      (suffix.device === null || isDevice(suffix.device));
    if (!valid) {
      invalidSuffixKeys.add(key);
      continue;
    }
    const entry: FoldedEntry = {
      sourceKey: key,
      baseKey: suffix.baseKey,
      qualifiers: {
        platform: suffix.platform as Platform | null,
        device: suffix.device as Device | null,
      },
      value,
    };
    const list = foldedByBase.get(suffix.baseKey) ?? [];
    list.push(entry);
    foldedByBase.set(suffix.baseKey, list);
  }
  return {
    record,
    foldedByBase,
    invalidSuffixKeys,
    ...(wrappedScalars === undefined ? {} : { wrappedScalars }),
  };
};

const isInterpretedBaseKey = (key: string): boolean =>
  (COVERED_KEY_FAMILIES as readonly string[]).includes(key) ||
  USAGE_DESCRIPTION_KEY.test(key);

interface VariantSource {
  readonly sourceKey: string;
  readonly qualifiers: Qualifiers;
  readonly exists: boolean;
  readonly value: JsonValue | undefined;
}

const variantSources = (
  root: RootKey,
  baseKey: string,
): readonly VariantSource[] => {
  const sources: VariantSource[] = [
    hasKey(root.record, baseKey)
      ? {
          sourceKey: baseKey,
          qualifiers: { platform: null, device: null },
          exists: true,
          value: ownValue(root.record, baseKey),
        }
      : {
          sourceKey: baseKey,
          qualifiers: { platform: null, device: null },
          exists: false,
          value: undefined,
        },
  ];
  for (const folded of root.foldedByBase.get(baseKey) ?? [])
    sources.push({
      sourceKey: folded.sourceKey,
      qualifiers: folded.qualifiers,
      exists: true,
      value: folded.value,
    });
  return sources;
};

const notDeclaredVariant = (
  source: VariantSource,
): {
  source_key: string;
  source_path: string;
  qualifiers: Qualifiers;
  status: "not_declared";
  declarations: never[];
  malformed: Malformed[];
  undocumented: Undocumented[];
} => ({
  source_key: source.sourceKey,
  source_path: source.sourceKey,
  qualifiers: source.qualifiers,
  status: "not_declared",
  declarations: [],
  malformed: [],
  undocumented: [],
});

const malformedVariant = (
  source: VariantSource,
  reason: string,
): {
  source_key: string;
  source_path: string;
  qualifiers: Qualifiers;
  status: "malformed";
  reason: string;
  raw_value: JsonValue;
  declarations: never[];
  malformed: Malformed[];
  undocumented: Undocumented[];
} => ({
  source_key: source.sourceKey,
  source_path: source.sourceKey,
  qualifiers: source.qualifiers,
  status: "malformed",
  reason,
  raw_value: source.value ?? null,
  declarations: [],
  malformed: [],
  undocumented: [],
});

const readStringFact = (
  record: JsonRecord,
  key: string,
  itemPath: string,
  meaning: string,
  sink: IssueSink,
): Fact | undefined => {
  if (!hasKey(record, key)) return undefined;
  const value = ownValue(record, key);
  if (typeof value !== "string") {
    addMalformed(
      sink,
      key,
      childPath(itemPath, key),
      key,
      meaning,
      value ?? null,
      `Expected a string for ${key}`,
    );
    return undefined;
  }
  return makeFact(value, key, childPath(itemPath, key), key, meaning);
};

const readStringArrayFacts = (
  record: JsonRecord,
  key: string,
  itemPath: string,
  meaning: string,
  sink: IssueSink,
): Fact[] | undefined => {
  if (!hasKey(record, key)) return undefined;
  const value = ownValue(record, key);
  const fieldPath = childPath(itemPath, key);
  if (!Array.isArray(value)) {
    addMalformed(
      sink,
      key,
      fieldPath,
      key,
      meaning,
      value ?? null,
      `Expected an array of strings for ${key}`,
    );
    return undefined;
  }
  const facts: Fact[] = [];
  value.forEach((item, index) => {
    const path = `${fieldPath}[${index}]`;
    if (typeof item !== "string") {
      addMalformed(
        sink,
        key,
        path,
        key,
        meaning,
        item,
        `Expected a string in ${key}`,
      );
      return;
    }
    facts.push(makeFact(item, key, path, key, meaning));
  });
  return facts;
};

const readClosedStringFact = (
  record: JsonRecord,
  key: string,
  itemPath: string,
  meaning: string,
  documentKey: string,
  documentedValues: ReadonlySet<string>,
  defaultValue: string,
  sink: IssueSink,
): Fact | undefined => {
  if (!hasKey(record, key))
    return makeFact(defaultValue, key, childPath(itemPath, key), key, meaning, {
      defaulted: true,
      status: "documented",
    });
  const value = ownValue(record, key);
  if (typeof value !== "string") {
    addMalformed(
      sink,
      key,
      childPath(itemPath, key),
      key,
      meaning,
      value ?? null,
      `Expected a string for ${key}`,
    );
    return undefined;
  }
  return makeFact(value, key, childPath(itemPath, key), key, meaning, {
    status: documentedValues.has(value)
      ? "documented"
      : "outside_documented_values",
  });
};

const readBooleanFact = (
  record: JsonRecord,
  key: string,
  itemPath: string,
  meaning: string,
  appleKey: string,
  defaultValue: boolean,
  sink: IssueSink,
): Fact | undefined => {
  if (!hasKey(record, key))
    return makeFact(
      defaultValue,
      key,
      childPath(itemPath, key),
      appleKey,
      meaning,
      { defaulted: true },
    );
  const value = ownValue(record, key);
  if (typeof value !== "boolean") {
    addMalformed(
      sink,
      key,
      childPath(itemPath, key),
      appleKey,
      meaning,
      value ?? null,
      `Expected a boolean for ${appleKey}`,
    );
    return undefined;
  }
  return makeFact(value, key, childPath(itemPath, key), appleKey, meaning);
};

const DECIMAL_STRING = /^-?\d+$/u;

const readServiceTimeoutFact = (
  record: JsonRecord,
  key: string,
  itemPath: string,
  meaning: string,
  sink: IssueSink,
): Fact | undefined => {
  if (!hasKey(record, key)) return undefined;
  const value = ownValue(record, key);
  const valid =
    typeof value === "number" ||
    (typeof value === "string" && DECIMAL_STRING.test(value));
  if (!valid) {
    addMalformed(
      sink,
      key,
      childPath(itemPath, key),
      key,
      meaning,
      value ?? null,
      `Expected a number or decimal string for ${key}`,
    );
    return undefined;
  }
  return makeFact(value, key, childPath(itemPath, key), key, meaning);
};

interface ItemContext {
  readonly sourceKey: string;
  readonly sourcePath: string;
  readonly sourceAppleKey: string;
  readonly meaning: string;
  readonly sink: IssueSink;
  readonly wrappedScalars?: PlistWrappedScalars;
}

const readStringDictionaryFact = (
  record: JsonRecord,
  key: string,
  itemPath: string,
  meaning: string,
  sink: IssueSink,
  wrappedScalars?: PlistWrappedScalars,
): Fact | undefined => {
  if (!hasKey(record, key)) return undefined;
  const value = ownValue(record, key);
  const path = childPath(itemPath, key);
  const dictionary = plistDictionary(value, wrappedScalars);
  if (dictionary === undefined) {
    addMalformed(
      sink,
      key,
      path,
      key,
      meaning,
      value ?? null,
      `Expected a dictionary for ${key}`,
    );
    return undefined;
  }
  if (Object.values(dictionary).some((entry) => typeof entry !== "string")) {
    addMalformed(
      sink,
      key,
      path,
      key,
      meaning,
      value ?? null,
      `Expected string values in ${key}`,
    );
    return undefined;
  }
  return makeFact(value ?? null, key, path, key, meaning);
};

const interpretUrlTypeItem = (
  value: JsonValue,
  context: ItemContext,
): UrlTypeItem | null => {
  const dictionary = plistDictionary(value, context.wrappedScalars);
  if (dictionary === undefined) {
    addMalformed(
      context.sink,
      context.sourceKey,
      context.sourcePath,
      context.sourceAppleKey,
      context.meaning,
      value,
      "Expected a dictionary entry",
    );
    return null;
  }
  addUndocumented(dictionary, context.sourcePath, URL_TYPE_KEYS, context.sink);
  const name = readStringFact(
    dictionary,
    "CFBundleURLName",
    context.sourcePath,
    "Display name of this URL type.",
    context.sink,
  );
  const schemes = readStringArrayFacts(
    dictionary,
    "CFBundleURLSchemes",
    context.sourcePath,
    "URL scheme handled by this URL type.",
    context.sink,
  );
  const role = readClosedStringFact(
    dictionary,
    "CFBundleTypeRole",
    context.sourcePath,
    "Role this URL type plays when opened.",
    "CFBundleTypeRole",
    ROLE_VALUES,
    "None",
    context.sink,
  );
  return {
    source_key: context.sourceKey,
    source_path: context.sourcePath,
    apple_key: context.sourceAppleKey,
    meaning: context.meaning,
    ...(name === undefined ? {} : { name }),
    ...(role === undefined ? {} : { role }),
    ...(schemes === undefined ? {} : { schemes }),
  };
};

const interpretDocumentTypeItem = (
  value: JsonValue,
  context: ItemContext,
): DocumentTypeItem | null => {
  const dictionary = plistDictionary(value, context.wrappedScalars);
  if (dictionary === undefined) {
    addMalformed(
      context.sink,
      context.sourceKey,
      context.sourcePath,
      context.sourceAppleKey,
      context.meaning,
      value,
      "Expected a dictionary entry",
    );
    return null;
  }
  addUndocumented(
    dictionary,
    context.sourcePath,
    DOCUMENT_TYPE_KEYS,
    context.sink,
  );
  const name = readStringFact(
    dictionary,
    "CFBundleTypeName",
    context.sourcePath,
    "Display name of this document type.",
    context.sink,
  );
  const contentTypes = readStringArrayFacts(
    dictionary,
    "LSItemContentTypes",
    context.sourcePath,
    "Uniform Type Identifiers of documents this type covers.",
    context.sink,
  );
  const role = readClosedStringFact(
    dictionary,
    "CFBundleTypeRole",
    context.sourcePath,
    "Role the app plays for this document type.",
    "CFBundleTypeRole",
    ROLE_VALUES,
    "None",
    context.sink,
  );
  const documentClass = readStringFact(
    dictionary,
    "NSDocumentClass",
    context.sourcePath,
    "Implementation class that handles this document type.",
    context.sink,
  );
  const handlerRank = readClosedStringFact(
    dictionary,
    "LSHandlerRank",
    context.sourcePath,
    "How the app ranks as a handler for this document type.",
    "LSHandlerRank",
    HANDLER_RANK_VALUES,
    "Default",
    context.sink,
  );
  return {
    source_key: context.sourceKey,
    source_path: context.sourcePath,
    apple_key: context.sourceAppleKey,
    meaning: context.meaning,
    ...(name === undefined ? {} : { name }),
    ...(contentTypes === undefined ? {} : { content_types: contentTypes }),
    ...(role === undefined ? {} : { role }),
    ...(documentClass === undefined ? {} : { document_class: documentClass }),
    ...(handlerRank === undefined ? {} : { handler_rank: handlerRank }),
  };
};

const interpretTypeDeclarationItem = (
  value: JsonValue,
  context: ItemContext,
): TypeDeclarationItem | null => {
  const dictionary = plistDictionary(value, context.wrappedScalars);
  if (dictionary === undefined) {
    addMalformed(
      context.sink,
      context.sourceKey,
      context.sourcePath,
      context.sourceAppleKey,
      context.meaning,
      value,
      "Expected a dictionary entry",
    );
    return null;
  }
  addUndocumented(
    dictionary,
    context.sourcePath,
    TYPE_DECLARATION_KEYS,
    context.sink,
  );
  const identifier = readStringFact(
    dictionary,
    "UTTypeIdentifier",
    context.sourcePath,
    "Uniform Type Identifier declared by this entry.",
    context.sink,
  );
  const conformances = readStringArrayFacts(
    dictionary,
    "UTTypeConformsTo",
    context.sourcePath,
    "Uniform Type Identifiers this type conforms to.",
    context.sink,
  );
  let tags:
    | {
        tag_class: string;
        source_path: string;
        values: Fact[];
      }[]
    | undefined;
  if (hasKey(dictionary, "UTTypeTagSpecification")) {
    const rawTags = ownValue(dictionary, "UTTypeTagSpecification");
    const tagsPath = childPath(context.sourcePath, "UTTypeTagSpecification");
    const tagDictionary = plistDictionary(rawTags, context.wrappedScalars);
    if (tagDictionary === undefined) {
      addMalformed(
        context.sink,
        "UTTypeTagSpecification",
        tagsPath,
        "UTTypeTagSpecification",
        "Filename extensions and MIME types associated with this type.",
        rawTags ?? null,
        "Expected a dictionary for UTTypeTagSpecification",
      );
    } else {
      tags = [];
      for (const tagClass of Object.keys(tagDictionary)) {
        const rawValue = ownValue(tagDictionary, tagClass);
        const tagPath = childPath(tagsPath, tagClass);
        const rawList = Array.isArray(rawValue) ? rawValue : [rawValue ?? null];
        const values: Fact[] = [];
        rawList.forEach((entry, index) => {
          const path = Array.isArray(rawValue)
            ? `${tagPath}[${index}]`
            : tagPath;
          if (typeof entry !== "string") {
            addMalformed(
              context.sink,
              tagClass,
              path,
              "UTTypeTagSpecification",
              "Filename extension or MIME type associated with this type.",
              entry,
              `Expected a string tag value for ${tagClass}`,
            );
            return;
          }
          values.push(
            makeFact(
              entry,
              tagClass,
              path,
              "UTTypeTagSpecification",
              "Filename extension or MIME type associated with this type.",
            ),
          );
        });
        tags.push({
          tag_class: tagClass,
          source_path: tagPath,
          values,
        });
      }
    }
  }
  return {
    source_key: context.sourceKey,
    source_path: context.sourcePath,
    apple_key: context.sourceAppleKey,
    meaning: context.meaning,
    ...(identifier === undefined ? {} : { identifier }),
    ...(conformances === undefined ? {} : { conformances }),
    ...(tags === undefined ? {} : { tags }),
  };
};

const interpretServiceItem = (
  value: JsonValue,
  context: ItemContext,
): ServiceItem | null => {
  const dictionary = plistDictionary(value, context.wrappedScalars);
  if (dictionary === undefined) {
    addMalformed(
      context.sink,
      context.sourceKey,
      context.sourcePath,
      context.sourceAppleKey,
      context.meaning,
      value,
      "Expected a dictionary entry",
    );
    return null;
  }
  addUndocumented(dictionary, context.sourcePath, SERVICE_KEYS, context.sink);
  const menuItem = readStringDictionaryFact(
    dictionary,
    "NSMenuItem",
    context.sourcePath,
    "Menu item title for this service.",
    context.sink,
    context.wrappedScalars,
  );
  const message = readStringFact(
    dictionary,
    "NSMessage",
    context.sourcePath,
    "Objective-C selector the service invokes.",
    context.sink,
  );
  const portName = readStringFact(
    dictionary,
    "NSPortName",
    context.sourcePath,
    "Port or registered object name that receives the message.",
    context.sink,
  );
  const sendTypes = readStringArrayFacts(
    dictionary,
    "NSSendTypes",
    context.sourcePath,
    "Pasteboard types the service accepts.",
    context.sink,
  );
  const returnTypes = readStringArrayFacts(
    dictionary,
    "NSReturnTypes",
    context.sourcePath,
    "Pasteboard types the service returns.",
    context.sink,
  );
  const keyEquivalent = readStringDictionaryFact(
    dictionary,
    "NSKeyEquivalent",
    context.sourcePath,
    "Keyboard shortcut for the service.",
    context.sink,
    context.wrappedScalars,
  );
  const timeout = readServiceTimeoutFact(
    dictionary,
    "NSTimeout",
    context.sourcePath,
    "Service timeout in milliseconds.",
    context.sink,
  );
  const userData = readStringFact(
    dictionary,
    "NSUserData",
    context.sourcePath,
    "Opaque string passed with the service request.",
    context.sink,
  );
  return {
    source_key: context.sourceKey,
    source_path: context.sourcePath,
    apple_key: context.sourceAppleKey,
    meaning: context.meaning,
    ...(menuItem === undefined ? {} : { menu_item: menuItem }),
    ...(message === undefined ? {} : { message }),
    ...(portName === undefined ? {} : { port_name: portName }),
    ...(sendTypes === undefined ? {} : { send_types: sendTypes }),
    ...(returnTypes === undefined ? {} : { return_types: returnTypes }),
    ...(keyEquivalent === undefined ? {} : { key_equivalent: keyEquivalent }),
    ...(timeout === undefined ? {} : { timeout_ms: timeout }),
    ...(userData === undefined ? {} : { user_data: userData }),
  };
};

type ArrayItemInterpreter<T> = (
  value: JsonValue,
  context: ItemContext,
) => T | null;

const interpretArrayFamily = <T>(
  root: RootKey,
  baseKey: string,
  meaning: string,
  interpretItem: ArrayItemInterpreter<T>,
): FamilyFor<T> => {
  const variants = variantSources(root, baseKey).map((source) => {
    if (!source.exists) return notDeclaredVariant(source);
    if (!Array.isArray(source.value))
      return malformedVariant(source, `Expected an array for ${baseKey}`);
    const sink: IssueSink = { malformed: [], undocumented: [] };
    const declarations: T[] = [];
    source.value.forEach((item, index) => {
      const itemPath = `${source.sourceKey}[${index}]`;
      const declaration = interpretItem(item, {
        sourceKey: source.sourceKey,
        sourcePath: itemPath,
        sourceAppleKey: baseKey,
        meaning: itemMeaning(baseKey),
        sink,
        ...(root.wrappedScalars === undefined
          ? {}
          : { wrappedScalars: root.wrappedScalars }),
      });
      if (declaration !== null) declarations.push(declaration);
    });
    return {
      source_key: source.sourceKey,
      source_path: source.sourceKey,
      qualifiers: source.qualifiers,
      status: "declared" as const,
      declarations,
      malformed: sink.malformed,
      undocumented: sink.undocumented,
    };
  });
  return {
    apple_key: baseKey,
    meaning,
    precedence_notes: [],
    variants,
  };
};

const itemMeaning = (baseKey: string): string =>
  ({
    CFBundleURLTypes: "One CFBundleURLTypes entry.",
    LSApplicationQueriesSchemes:
      "One scheme the app may query with canOpenURL:.",
    CFBundleDocumentTypes: "One CFBundleDocumentTypes entry.",
    UTExportedTypeDeclarations: "One exported type declaration entry.",
    UTImportedTypeDeclarations: "One imported type declaration entry.",
    NSUserActivityTypes: "One user activity type the app declares.",
    NSServices: "One NSServices entry.",
    UIBackgroundModes: "One background execution mode declared by the app.",
    BGTaskSchedulerPermittedIdentifiers:
      "One background task identifier the app may schedule.",
  })[baseKey] ?? `One ${baseKey} entry.`;

const interpretSimpleStringArrayItem = (
  value: JsonValue,
  context: ItemContext,
): Fact | null => {
  if (typeof value !== "string") {
    addMalformed(
      context.sink,
      context.sourceKey,
      context.sourcePath,
      context.sourceAppleKey,
      context.meaning,
      value,
      `Expected a string element for ${context.sourceAppleKey}`,
    );
    return null;
  }
  return makeFact(
    value,
    context.sourceKey,
    context.sourcePath,
    context.sourceAppleKey,
    context.meaning,
  );
};

const interpretBackgroundModeItem = (
  value: JsonValue,
  context: ItemContext,
): Fact | null => {
  if (typeof value !== "string") {
    addMalformed(
      context.sink,
      context.sourceKey,
      context.sourcePath,
      context.sourceAppleKey,
      context.meaning,
      value,
      "Expected a string background mode",
    );
    return null;
  }
  return makeFact(
    value,
    context.sourceKey,
    context.sourcePath,
    context.sourceAppleKey,
    context.meaning,
    {
      status: BACKGROUND_MODES.has(value)
        ? "documented"
        : "outside_documented_values",
    },
  );
};

const interpretExtensionPoint = (root: RootKey): FamilyFor<ExtensionItem> => {
  const baseKey = "NSExtension";
  const meaning =
    "App extension declaration and the extension point declared by NSExtensionPointIdentifier.";
  const variants = variantSources(root, baseKey).map((source) => {
    if (!source.exists) return notDeclaredVariant(source);
    const dictionary = plistDictionary(source.value, root.wrappedScalars);
    if (dictionary === undefined)
      return malformedVariant(source, "Expected a dictionary for NSExtension");
    const sink: IssueSink = { malformed: [], undocumented: [] };
    addUndocumented(dictionary, source.sourceKey, EXTENSION_KEYS, sink);
    const identifierMeaning =
      "Extension point identifier the extension plugs into.";
    let identifier: Fact | undefined;
    if (hasKey(dictionary, "NSExtensionPointIdentifier")) {
      const raw = ownValue(dictionary, "NSExtensionPointIdentifier");
      const path = childPath(source.sourceKey, "NSExtensionPointIdentifier");
      if (typeof raw !== "string") {
        addMalformed(
          sink,
          "NSExtensionPointIdentifier",
          path,
          "NSExtensionPointIdentifier",
          identifierMeaning,
          raw ?? null,
          "Expected a string for NSExtensionPointIdentifier",
        );
      } else {
        identifier = makeFact(
          raw,
          "NSExtensionPointIdentifier",
          path,
          "NSExtensionPointIdentifier",
          identifierMeaning,
          {
            status: EXTENSION_POINTS.has(raw)
              ? "listed_on_apple_key_page"
              : "not_listed_on_apple_key_page",
          },
        );
      }
    }
    return {
      source_key: source.sourceKey,
      source_path: source.sourceKey,
      qualifiers: source.qualifiers,
      status: "declared" as const,
      declarations: [
        {
          source_key: source.sourceKey,
          source_path: source.sourceKey,
          apple_key: baseKey,
          meaning: "One NSExtension dictionary.",
          ...(identifier === undefined
            ? {}
            : { extension_point_identifier: identifier }),
        },
      ],
      malformed: sink.malformed,
      undocumented: sink.undocumented,
    };
  });
  return {
    apple_key: baseKey,
    meaning,
    precedence_notes: [],
    variants,
  };
};

const interpretUsageDescriptions = (root: RootKey): UsageDescriptions => {
  const entries: UsageEntry[] = [];
  for (const key of Object.keys(root.record)) {
    const suffix = parseSuffixedKey(key);
    let baseKey = key;
    let qualifiers: Qualifiers = { platform: null, device: null };
    if (suffix !== null) {
      if (root.invalidSuffixKeys.has(key)) continue;
      baseKey = suffix.baseKey;
      if (!isPlatform(suffix.platform ?? "") && suffix.platform !== null)
        continue;
      if (!isDevice(suffix.device ?? "") && suffix.device !== null) continue;
      qualifiers = {
        platform: suffix.platform as Platform | null,
        device: suffix.device as Device | null,
      };
    }
    if (!USAGE_DESCRIPTION_KEY.test(baseKey)) continue;
    const resource = USAGE_RESOURCES[baseKey];
    const listed = resource !== undefined;
    const meaning = listed
      ? `Usage description shown when the app requests access to the ${resource} protected resource.`
      : "Usage-description-shaped key that is not listed in Apple's Protected resources; reported because it matches NS*UsageDescription.";
    const raw = ownValue(root.record, key);
    const entryBase = {
      source_key: key,
      source_path: key,
      qualifiers,
      apple_key: baseKey,
      meaning,
      protected_resource: resource ?? null,
      key_status: listed
        ? ("listed_in_protected_resources" as const)
        : ("not_listed_in_protected_resources" as const),
    };
    if (typeof raw === "string") {
      entries.push({
        ...entryBase,
        status: "declared",
        text: makeFact(
          raw,
          key,
          key,
          baseKey,
          "Usage description text as written in this plist.",
        ),
      });
    } else {
      entries.push({
        ...entryBase,
        status: "malformed",
        raw_value: raw ?? null,
        reason: `Expected a string for ${key}`,
      });
    }
  }
  return {
    apple_key: "NS*UsageDescription",
    meaning:
      "Usage descriptions for protected resources, keyed by NS*UsageDescription.",
    status: entries.length === 0 ? "not_declared" : "declared",
    entries,
  };
};

const atsGlobalFact = (
  ats: JsonRecord,
  atsPath: string,
  key: (typeof ATS_GLOBAL_KEYS)[number],
  meaning: string,
  sink: IssueSink,
): Fact | null =>
  readBooleanFact(ats, key, atsPath, meaning, key, false, sink) ?? null;

const interpretAtsItem = (
  value: JsonRecord,
  source: VariantSource,
  sink: IssueSink,
  wrappedScalars?: PlistWrappedScalars,
): AtsItem => {
  const atsPath = source.sourceKey;
  for (const key of Object.keys(value))
    if (!ATS_DOCUMENTED_KEYS.has(key)) {
      const raw = ownValue(value, key);
      if (raw === undefined) continue;
      sink.undocumented.push({
        key,
        value: raw,
        source_path: childPath(atsPath, key),
      });
    }

  const globals = {
    arbitrary_loads: atsGlobalFact(
      value,
      atsPath,
      "NSAllowsArbitraryLoads",
      "Whether arbitrary loads are allowed globally.",
      sink,
    ),
    arbitrary_loads_for_media: atsGlobalFact(
      value,
      atsPath,
      "NSAllowsArbitraryLoadsForMedia",
      "Whether arbitrary loads are allowed for media.",
      sink,
    ),
    arbitrary_loads_in_web_content: atsGlobalFact(
      value,
      atsPath,
      "NSAllowsArbitraryLoadsInWebContent",
      "Whether arbitrary loads are allowed in web views.",
      sink,
    ),
    local_networking: atsGlobalFact(
      value,
      atsPath,
      "NSAllowsLocalNetworking",
      "Whether loads to local network hosts are allowed without ATS requirements.",
      sink,
    ),
  };

  const presentOverrideKeys = ATS_OVERRIDE_GLOBAL_KEYS.filter((key) =>
    hasKey(value, key),
  );
  const overrideGlobals: Readonly<
    Record<(typeof ATS_OVERRIDE_GLOBAL_KEYS)[number], Fact | null>
  > = {
    NSAllowsArbitraryLoadsForMedia: globals.arbitrary_loads_for_media,
    NSAllowsArbitraryLoadsInWebContent: globals.arbitrary_loads_in_web_content,
    NSAllowsLocalNetworking: globals.local_networking,
  };
  const malformedOverrideKeys = presentOverrideKeys.filter(
    (key) => overrideGlobals[key] === null,
  );
  const arbitraryLoadsEnabled =
    globals.arbitrary_loads !== null &&
    globals.arbitrary_loads.value === true &&
    globals.arbitrary_loads.defaulted === false;
  const earlyEffective: AtsRule["effective_arbitrary_loads"] =
    globals.arbitrary_loads === null
      ? "unknown"
      : arbitraryLoadsEnabled
        ? "YES"
        : "NO";
  const lateEffective: AtsRule["effective_arbitrary_loads"] =
    presentOverrideKeys.length > 0
      ? malformedOverrideKeys.length > 0
        ? "unknown"
        : "NO"
      : globals.arbitrary_loads === null
        ? "unknown"
        : arbitraryLoadsEnabled
          ? "YES"
          : "NO";
  const arbitraryLoadRules: AtsRule[] = [
    {
      platform_range: "iOS 9.0 and macOS 10.11",
      effective_arbitrary_loads: earlyEffective,
      rule:
        globals.arbitrary_loads === null
          ? "NSAllowsArbitraryLoads has a malformed value; the effective arbitrary-loads setting on iOS 9.0 and macOS 10.11 is unknown, and the other global exception keys are ignored on those systems."
          : "NSAllowsArbitraryLoads applies on iOS 9.0 and macOS 10.11; the other global exception keys are ignored on those systems.",
      governing_keys: ["NSAllowsArbitraryLoads"],
      ignored_keys: [...ATS_OVERRIDE_GLOBAL_KEYS],
    },
    {
      platform_range: "iOS 10 or later and macOS 10.12 or later",
      effective_arbitrary_loads: lateEffective,
      rule:
        presentOverrideKeys.length > 0
          ? malformedOverrideKeys.length > 0
            ? `${presentOverrideKeys.join(", ")} present; ${malformedOverrideKeys.join(", ")} has a malformed value, so the effective arbitrary-loads setting on iOS 10 or later and macOS 10.12 or later is unknown.`
            : `${presentOverrideKeys.join(", ")} present; NSAllowsArbitraryLoads is ignored (effective NO) on iOS 10 or later and macOS 10.12 or later.`
          : globals.arbitrary_loads === null
            ? "NSAllowsArbitraryLoads has a malformed value; the effective arbitrary-loads setting on iOS 10 or later and macOS 10.12 or later is unknown."
            : "NSAllowsArbitraryLoads applies on iOS 10 or later and macOS 10.12 or later when no other global exception key is present.",
      governing_keys:
        presentOverrideKeys.length > 0
          ? [...presentOverrideKeys]
          : ["NSAllowsArbitraryLoads"],
      ignored_keys:
        presentOverrideKeys.length > 0 ? ["NSAllowsArbitraryLoads"] : [],
    },
  ];

  const exceptionDomains: ExceptionDomain[] = [];
  if (hasKey(value, "NSExceptionDomains")) {
    const rawDomains = ownValue(value, "NSExceptionDomains");
    const domainsPath = childPath(atsPath, "NSExceptionDomains");
    const domainDictionary = plistDictionary(rawDomains, wrappedScalars);
    if (domainDictionary === undefined) {
      addMalformed(
        sink,
        "NSExceptionDomains",
        domainsPath,
        "NSExceptionDomains",
        "Per-domain ATS exceptions.",
        rawDomains ?? null,
        "Expected a dictionary for NSExceptionDomains",
      );
    } else {
      for (const domain of Object.keys(domainDictionary)) {
        const rawDomain = ownValue(domainDictionary, domain);
        const domainPath = childPath(domainsPath, domain);
        const statement =
          "NSExceptionDomains declares ATS exceptions for this domain; the global ATS exception keys do not apply to this domain even when NSExceptionDomains is empty. NSIncludesSubdomains controls whether subdomains are included.";
        const domainDictionaryEntry = plistDictionary(
          rawDomain,
          wrappedScalars,
        );
        if (domainDictionaryEntry === undefined) {
          exceptionDomains.push({
            domain,
            source_path: domainPath,
            meaning:
              "One NSExceptionDomains entry and its documented ATS defaults.",
            status: "malformed",
            reason: "Expected a dictionary for the exception domain",
            raw_value: rawDomain ?? null,
            statement,
            global_keys_ignored: true,
          });
          continue;
        }
        addUndocumented(
          domainDictionaryEntry,
          domainPath,
          EXCEPTION_DOMAIN_KEYS,
          sink,
        );
        const includesSubdomains = readBooleanFact(
          domainDictionaryEntry,
          "NSIncludesSubdomains",
          domainPath,
          "Whether this exception domain also includes its subdomains.",
          "NSIncludesSubdomains",
          false,
          sink,
        );
        const allowsInsecure = readBooleanFact(
          domainDictionaryEntry,
          "NSExceptionAllowsInsecureHTTPLoads",
          domainPath,
          "Whether insecure HTTP loads are allowed for this domain.",
          "NSExceptionAllowsInsecureHTTPLoads",
          false,
          sink,
        );
        const minimumTls = readClosedStringFact(
          domainDictionaryEntry,
          "NSExceptionMinimumTLSVersion",
          domainPath,
          "Minimum TLS version this domain requires.",
          "NSExceptionMinimumTLSVersion",
          TLS_VERSIONS,
          "TLSv1.2",
          sink,
        );
        const forwardSecrecy = readBooleanFact(
          domainDictionaryEntry,
          "NSExceptionRequiresForwardSecrecy",
          domainPath,
          "Whether this domain requires perfect forward secrecy.",
          "NSExceptionRequiresForwardSecrecy",
          true,
          sink,
        );
        const certificateTransparency = readBooleanFact(
          domainDictionaryEntry,
          "NSRequiresCertificateTransparency",
          domainPath,
          "Whether this domain requires Certificate Transparency.",
          "NSRequiresCertificateTransparency",
          false,
          sink,
        );
        exceptionDomains.push({
          domain,
          source_path: domainPath,
          meaning:
            "One NSExceptionDomains entry and its documented ATS defaults.",
          status: "declared",
          statement,
          global_keys_ignored: true,
          ...(includesSubdomains === undefined
            ? {}
            : { includes_subdomains: includesSubdomains }),
          ...(allowsInsecure === undefined
            ? {}
            : { allows_insecure_http_loads: allowsInsecure }),
          ...(minimumTls === undefined
            ? {}
            : { minimum_tls_version: minimumTls }),
          ...(forwardSecrecy === undefined
            ? {}
            : { requires_forward_secrecy: forwardSecrecy }),
          ...(certificateTransparency === undefined
            ? {}
            : {
                requires_certificate_transparency: certificateTransparency,
              }),
        });
      }
    }
  }

  const pinnedDomains: PinnedDomain[] = [];
  if (hasKey(value, "NSPinnedDomains")) {
    const rawDomains = ownValue(value, "NSPinnedDomains");
    const domainsPath = childPath(atsPath, "NSPinnedDomains");
    const domainDictionary = plistDictionary(rawDomains, wrappedScalars);
    if (domainDictionary === undefined) {
      addMalformed(
        sink,
        "NSPinnedDomains",
        domainsPath,
        "NSPinnedDomains",
        "Per-domain certificate pinning declarations.",
        rawDomains ?? null,
        "Expected a dictionary for NSPinnedDomains",
      );
    } else {
      for (const domain of Object.keys(domainDictionary)) {
        const rawDomain = ownValue(domainDictionary, domain);
        const domainPath = childPath(domainsPath, domain);
        const meaning =
          "One NSPinnedDomains entry with its included subdomains and CA or leaf SPKI pins.";
        const pinnedDomainEntry = plistDictionary(rawDomain, wrappedScalars);
        if (pinnedDomainEntry === undefined) {
          pinnedDomains.push({
            domain,
            source_path: domainPath,
            meaning,
            status: "malformed",
            reason: "Expected a dictionary for the pinned domain",
            raw_value: rawDomain ?? null,
            ca_identities_status: "unknown",
            ca_identities: [],
            leaf_identities_status: "unknown",
            leaf_identities: [],
          });
          continue;
        }
        addUndocumented(
          pinnedDomainEntry,
          domainPath,
          PINNED_DOMAIN_KEYS,
          sink,
        );
        const includesSubdomains = readBooleanFact(
          pinnedDomainEntry,
          "NSIncludesSubdomains",
          domainPath,
          "Whether this pinned domain also includes its subdomains.",
          "NSIncludesSubdomains",
          false,
          sink,
        );
        const readIdentities = (
          categoryKey: "NSPinnedCAIdentities" | "NSPinnedLeafIdentities",
          categoryMeaning: string,
        ): {
          readonly status: z.infer<typeof pinCategoryStatusSchema>;
          readonly identities: PinnedIdentity[];
        } => {
          if (!hasKey(pinnedDomainEntry, categoryKey))
            return { status: "not_declared", identities: [] };
          const rawList = ownValue(pinnedDomainEntry, categoryKey);
          const listPath = childPath(domainPath, categoryKey);
          if (!Array.isArray(rawList)) {
            addMalformed(
              sink,
              categoryKey,
              listPath,
              categoryKey,
              categoryMeaning,
              rawList ?? null,
              `Expected an array for ${categoryKey}`,
            );
            return { status: "malformed", identities: [] };
          }
          const identities: PinnedIdentity[] = [];
          let malformedEntry = false;
          rawList.forEach((rawIdentity, index) => {
            const identityPath = `${listPath}[${index}]`;
            const identityDictionary = plistDictionary(
              rawIdentity,
              wrappedScalars,
            );
            if (identityDictionary === undefined) {
              malformedEntry = true;
              addMalformed(
                sink,
                categoryKey,
                identityPath,
                categoryKey,
                categoryMeaning,
                rawIdentity,
                `Expected a dictionary in ${categoryKey}`,
              );
              return;
            }
            addUndocumented(
              identityDictionary,
              identityPath,
              PINNED_IDENTITY_KEYS,
              sink,
            );
            const fixtureKey = "SPKI-SHA256-BASE64";
            const fixtureMeaning =
              "Base64-encoded SHA-256 digest of the certificate public key.";
            if (!hasKey(identityDictionary, fixtureKey)) {
              malformedEntry = true;
              addMalformed(
                sink,
                fixtureKey,
                identityPath,
                fixtureKey,
                fixtureMeaning,
                rawIdentity,
                `Expected ${fixtureKey} in ${categoryKey} entry`,
              );
              return;
            }
            const rawPin = ownValue(identityDictionary, fixtureKey);
            if (typeof rawPin !== "string") {
              malformedEntry = true;
              addMalformed(
                sink,
                fixtureKey,
                childPath(identityPath, fixtureKey),
                fixtureKey,
                fixtureMeaning,
                rawPin ?? null,
                `Expected a string for ${fixtureKey}`,
              );
              return;
            }
            identities.push({
              source_key: categoryKey,
              source_path: identityPath,
              apple_key: "SPKI-SHA256-BASE64",
              meaning: categoryMeaning,
              spki_sha256_base64: makeFact(
                rawPin,
                fixtureKey,
                childPath(identityPath, fixtureKey),
                fixtureKey,
                fixtureMeaning,
              ),
            });
          });
          return {
            status: malformedEntry ? "malformed" : "declared",
            identities,
          };
        };
        const ca = readIdentities(
          "NSPinnedCAIdentities",
          "Base64-encoded SHA-256 SPKI pin for a pinned CA certificate.",
        );
        const leaf = readIdentities(
          "NSPinnedLeafIdentities",
          "Base64-encoded SHA-256 SPKI pin for a pinned leaf certificate.",
        );
        const categoriesKnown =
          ca.status !== "malformed" &&
          leaf.status !== "malformed" &&
          ca.status !== "unknown" &&
          leaf.status !== "unknown";
        const requiresEach =
          categoriesKnown &&
          ca.status === "declared" &&
          leaf.status === "declared";
        const rule = !categoriesKnown
          ? undefined
          : requiresEach
            ? "Both NSPinnedCAIdentities and NSPinnedLeafIdentities are given; ATS requires the server to match one identity in each category."
            : ca.status === "declared" || leaf.status === "declared"
              ? "One pin category is given; ATS requires the server to match one identity in that category."
              : "No pin identities are declared for this domain.";
        pinnedDomains.push({
          domain,
          source_path: domainPath,
          meaning,
          status: "declared",
          ...(includesSubdomains === undefined
            ? {}
            : { includes_subdomains: includesSubdomains }),
          ca_identities_status: ca.status,
          ca_identities: ca.identities,
          leaf_identities_status: leaf.status,
          leaf_identities: leaf.identities,
          ...(rule === undefined
            ? {}
            : { requires_match_in_each_category: requiresEach, rule }),
        });
      }
    }
  }

  return {
    source_key: source.sourceKey,
    source_path: source.sourceKey,
    apple_key: "NSAppTransportSecurity",
    meaning: "One NSAppTransportSecurity dictionary.",
    globals,
    arbitrary_load_rules: arbitraryLoadRules,
    exception_domains: exceptionDomains,
    pinned_domains: pinnedDomains,
  };
};

const interpretAppTransportSecurity = (root: RootKey): FamilyFor<AtsItem> => {
  const baseKey = "NSAppTransportSecurity";
  const meaning =
    "App Transport Security global exceptions, per-domain exceptions and certificate pinning declarations.";
  const variants = variantSources(root, baseKey).map((source) => {
    if (!source.exists) return notDeclaredVariant(source);
    const dictionary = plistDictionary(source.value, root.wrappedScalars);
    if (dictionary === undefined)
      return malformedVariant(
        source,
        "Expected a dictionary for NSAppTransportSecurity",
      );
    const sink: IssueSink = { malformed: [], undocumented: [] };
    const declaration = interpretAtsItem(
      dictionary,
      source,
      sink,
      root.wrappedScalars,
    );
    return {
      source_key: source.sourceKey,
      source_path: source.sourceKey,
      qualifiers: source.qualifiers,
      status: "declared" as const,
      declarations: [declaration],
      malformed: sink.malformed,
      undocumented: sink.undocumented,
    };
  });
  return {
    apple_key: baseKey,
    meaning,
    precedence_notes: [],
    variants,
  };
};

const qualifiersOverlap = (left: Qualifiers, right: Qualifiers): boolean =>
  (left.platform === null ||
    right.platform === null ||
    left.platform === right.platform) &&
  (left.device === null ||
    right.device === null ||
    left.device === right.device);

const interpretApplied = (root: RootKey): AppliedResult => {
  const urlTypes = interpretArrayFamily(
    root,
    "CFBundleURLTypes",
    "URL schemes the app can open, declared by CFBundleURLTypes.",
    interpretUrlTypeItem,
  );
  const queriedSchemes = interpretArrayFamily(
    root,
    "LSApplicationQueriesSchemes",
    "URL schemes the app may test with canOpenURL:, declared by LSApplicationQueriesSchemes.",
    interpretSimpleStringArrayItem,
  );
  const documentTypes = interpretArrayFamily(
    root,
    "CFBundleDocumentTypes",
    "Document types the app can open or edit.",
    interpretDocumentTypeItem,
  );
  const exportedTypes = interpretArrayFamily(
    root,
    "UTExportedTypeDeclarations",
    "Uniform Type Identifiers the app exports.",
    interpretTypeDeclarationItem,
  );
  const importedTypes = interpretArrayFamily(
    root,
    "UTImportedTypeDeclarations",
    "Uniform Type Identifiers the app imports.",
    interpretTypeDeclarationItem,
  );
  const userActivityTypes = interpretArrayFamily(
    root,
    "NSUserActivityTypes",
    "Activity types the app may hand off or continue.",
    interpretSimpleStringArrayItem,
  );
  const services = interpretArrayFamily(
    root,
    "NSServices",
    "Services the app provides to other apps through the Services menu.",
    interpretServiceItem,
  );
  const extensionPoint = interpretExtensionPoint(root);
  const backgroundModes = interpretArrayFamily(
    root,
    "UIBackgroundModes",
    "Background execution modes the app declares.",
    interpretBackgroundModeItem,
  );
  const backgroundTasks = interpretArrayFamily(
    root,
    "BGTaskSchedulerPermittedIdentifiers",
    "Identifiers of background tasks the app may schedule.",
    interpretSimpleStringArrayItem,
  );
  const usageDescriptions = interpretUsageDescriptions(root);
  const ats = interpretAppTransportSecurity(root);

  const exportedIdentifiers = new Map<string, Map<string, Qualifiers>>();
  for (const variant of exportedTypes.variants)
    for (const declaration of variant.declarations) {
      const identifier = declaration.identifier?.value;
      if (typeof identifier !== "string") continue;
      const matches = exportedIdentifiers.get(identifier) ?? new Map();
      if (!matches.has(variant.source_key))
        matches.set(variant.source_key, variant.qualifiers);
      exportedIdentifiers.set(identifier, matches);
    }
  const importedNotes: string[] = [];
  const notedImportedDeclarations = new Set<string>();
  for (const variant of importedTypes.variants)
    for (const declaration of variant.declarations) {
      const identifier = declaration.identifier?.value;
      if (typeof identifier !== "string") continue;
      const noteKey = `${variant.source_key}\u0000${identifier}`;
      if (notedImportedDeclarations.has(noteKey)) continue;
      const matches = [...(exportedIdentifiers.get(identifier) ?? [])].filter(
        ([, qualifiers]) => qualifiersOverlap(qualifiers, variant.qualifiers),
      );
      if (matches.length === 0) continue;
      notedImportedDeclarations.add(noteKey);
      const exportedSourceKeys = matches.map(([sourceKey]) => sourceKey);
      const qualified =
        variant.source_key !== "UTImportedTypeDeclarations" ||
        exportedSourceKeys.some(
          (sourceKey) => sourceKey !== "UTExportedTypeDeclarations",
        );
      importedNotes.push(
        qualified
          ? `Identifier ${identifier} is also declared in UTExportedTypeDeclarations for overlapping qualifiers (${exportedSourceKeys.join(", ")} and ${variant.source_key}); the exported declaration takes precedence.`
          : `Identifier ${identifier} is also declared in UTExportedTypeDeclarations; the exported declaration takes precedence.`,
      );
    }
  const importedTypesResult: FamilyFor<TypeDeclarationItem> =
    importedNotes.length === 0
      ? importedTypes
      : { ...importedTypes, precedence_notes: importedNotes };

  const foldedKeys: FoldedKey[] = [];
  for (const key of Object.keys(root.record)) {
    const suffix = parseSuffixedKey(key);
    if (suffix === null || root.invalidSuffixKeys.has(key)) continue;
    const value = ownValue(root.record, key);
    if (value === undefined) continue;
    foldedKeys.push({
      base_key: suffix.baseKey,
      source_key: key,
      source_path: key,
      qualifiers: {
        platform: suffix.platform as Platform | null,
        device: suffix.device as Device | null,
      },
      interpreted: isInterpretedBaseKey(suffix.baseKey),
      value,
    });
  }

  const unrecognizedQualifiers: UnrecognizedQualifier[] = [];
  for (const key of Object.keys(root.record)) {
    if (!root.invalidSuffixKeys.has(key)) continue;
    const suffix = parseSuffixedKey(key);
    if (suffix === null) continue;
    const value = ownValue(root.record, key);
    if (value === undefined) continue;
    unrecognizedQualifiers.push({
      source_key: key,
      source_path: key,
      base_key: suffix.baseKey,
      qualifiers: { platform: suffix.platform, device: suffix.device },
      reason:
        "This suffix qualifier is unrecognized: it is not among Apple's listed platform or device qualifiers, so the key is not folded.",
      value,
    });
  }

  return {
    applied: true,
    reason: null,
    covered_key_families: [...COVERED_KEY_FAMILIES],
    entry_points: {
      url_types: urlTypes,
      queried_schemes: queriedSchemes,
      document_types: documentTypes,
      exported_type_declarations: exportedTypes,
      imported_type_declarations: importedTypesResult,
      user_activity_types: userActivityTypes,
      services,
      extension_point: extensionPoint,
    },
    capabilities: {
      background_modes: backgroundModes,
      background_tasks: backgroundTasks,
      usage_descriptions: usageDescriptions,
    },
    app_transport_security: ats,
    folded_keys: foldedKeys,
    unrecognized_qualifiers: unrecognizedQualifiers,
    limitations: [...LIMITATIONS],
  };
};

const fileBasename = (sourcePath: string): string => posix.basename(sourcePath);

export const interpretInfoPlist = (
  sourcePath: string,
  value: JsonValue,
  wrappedScalars?: PlistWrappedScalars,
): InfoPlistInterpretation => {
  const name = fileBasename(sourcePath);
  if (name !== "Info.plist")
    return {
      applied: false,
      reason: `This section is interpreted only for a file named exactly Info.plist; the selected file is named ${name || "unspecified"}.`,
      covered_key_families: [...COVERED_KEY_FAMILIES],
      limitations: [...LIMITATIONS],
    };
  const dictionary = plistDictionary(value, wrappedScalars);
  if (dictionary === undefined)
    return {
      applied: false,
      reason:
        "This section is interpreted only when Info.plist has a dictionary root; this value is not a dictionary.",
      covered_key_families: [...COVERED_KEY_FAMILIES],
      limitations: [...LIMITATIONS],
    };
  if (exceedsInterpretationRepresentation(dictionary))
    return {
      applied: false,
      reason: `Interpretation was not applied because its derived output, including generated defaults and schema copies, would exceed the fixed ${String(MAX_INTERPRETATION_REPRESENTATION_BYTES / (1024 * 1024))} MiB representation allowance; the raw plist value is still returned unchanged.`,
      covered_key_families: [...COVERED_KEY_FAMILIES],
      limitations: [...LIMITATIONS],
    };
  return interpretApplied(collectRootKeys(dictionary, wrappedScalars));
};
