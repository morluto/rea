export const PRIVACY_VALUE_SETS = {
  source:
    "https://developer.apple.com/documentation/bundleresources/app-privacy-configuration",
  retrieved: "2026-12-25",
} as const;

export const REQUIRED_REASON_CATEGORIES = [
  "NSPrivacyAccessedAPICategoryFileTimestamp",
  "NSPrivacyAccessedAPICategorySystemBootTime",
  "NSPrivacyAccessedAPICategoryDiskSpace",
  "NSPrivacyAccessedAPICategoryActiveKeyboards",
  "NSPrivacyAccessedAPICategoryUserDefaults",
] as const;
export type RequiredReasonCategory =
  (typeof REQUIRED_REASON_CATEGORIES)[number];

const FILE_TIMESTAMP = "NSPrivacyAccessedAPICategoryFileTimestamp";
const BOOT_TIME = "NSPrivacyAccessedAPICategorySystemBootTime";
const DISK_SPACE = "NSPrivacyAccessedAPICategoryDiskSpace";
const KEYBOARDS = "NSPrivacyAccessedAPICategoryActiveKeyboards";
const USER_DEFAULTS = "NSPrivacyAccessedAPICategoryUserDefaults";

export const isRequiredReasonCategory = (
  value: unknown,
): value is RequiredReasonCategory =>
  REQUIRED_REASON_CATEGORIES.some((category) => category === value);

export const REQUIRED_REASONS: Readonly<
  Record<RequiredReasonCategory, readonly string[]>
> = {
  [FILE_TIMESTAMP]: ["DDA9.1", "C617.1", "3B52.1", "0A2A.1"],
  [BOOT_TIME]: ["35F9.1", "8FFB.1", "3D61.1"],
  [DISK_SPACE]: ["85F4.1", "E174.1", "7D9E.1", "B728.1"],
  [KEYBOARDS]: ["3EC4.1", "54BD.1"],
  [USER_DEFAULTS]: ["CA92.1", "1C8F.1", "C56D.1", "AC6B.1"],
};

export interface RequiredReasonSymbol {
  readonly categories: readonly RequiredReasonCategory[];
  readonly basis: "function" | "reference";
}

const symbols = (
  basis: RequiredReasonSymbol["basis"],
  categories: readonly RequiredReasonCategory[],
  names: readonly string[],
): (readonly [string, RequiredReasonSymbol])[] =>
  names.map((name) => [name, { categories, basis }]);

const REQUIRED_REASON_SYMBOLS: ReadonlyMap<string, RequiredReasonSymbol> =
  new Map([
    ...symbols(
      "function",
      [FILE_TIMESTAMP],
      ["_stat", "_fstat", "_fstatat", "_lstat", "_getattrlistbulk"],
    ),
    ...symbols(
      "function",
      [FILE_TIMESTAMP, DISK_SPACE],
      ["_getattrlist", "_fgetattrlist", "_getattrlistat"],
    ),
    ...symbols(
      "function",
      [DISK_SPACE],
      ["_statfs", "_statvfs", "_fstatfs", "_fstatvfs"],
    ),
    ...symbols("function", [BOOT_TIME], ["_mach_absolute_time"]),
    ...symbols(
      "reference",
      [FILE_TIMESTAMP],
      [
        "_NSFileCreationDate",
        "_NSFileModificationDate",
        "_NSURLContentModificationDateKey",
        "_NSURLCreationDateKey",
      ],
    ),
    ...symbols(
      "reference",
      [DISK_SPACE],
      [
        "_NSURLVolumeAvailableCapacityKey",
        "_NSURLVolumeAvailableCapacityForImportantUsageKey",
        "_NSURLVolumeAvailableCapacityForOpportunisticUsageKey",
        "_NSURLVolumeTotalCapacityKey",
        "_NSFileSystemFreeSize",
        "_NSFileSystemSize",
      ],
    ),
    ...symbols("reference", [KEYBOARDS], ["_OBJC_CLASS_$_UITextInputMode"]),
    ...symbols("reference", [USER_DEFAULTS], ["_OBJC_CLASS_$_NSUserDefaults"]),
  ]);

export const requiredReasonSymbol = (
  imported: string,
): RequiredReasonSymbol | undefined =>
  REQUIRED_REASON_SYMBOLS.get(imported) ??
  REQUIRED_REASON_SYMBOLS.get(
    imported.replace(/\$(?:INODE64|UNIX2003).*$/u, ""),
  );

const COLLECTED_DATA_TYPE = "NSPrivacyCollectedDataType";
export const COLLECTED_DATA_TYPES: ReadonlySet<string> = new Set(
  [
    "Name",
    "EmailAddress",
    "PhoneNumber",
    "PhysicalAddress",
    "OtherUserContactInfo",
    "Health",
    "Fitness",
    "PaymentInfo",
    "CreditInfo",
    "OtherFinancialInfo",
    "PreciseLocation",
    "CoarseLocation",
    "SensitiveInfo",
    "Contacts",
    "EmailsOrTextMessages",
    "PhotosorVideos",
    "AudioData",
    "GameplayContent",
    "CustomerSupport",
    "OtherUserContent",
    "BrowsingHistory",
    "SearchHistory",
    "UserID",
    "DeviceID",
    "PurchaseHistory",
    "ProductInteraction",
    "AdvertisingData",
    "OtherUsageData",
    "CrashData",
    "PerformanceData",
    "OtherDiagnosticData",
    "EnvironmentScanning",
    "Hands",
    "Head",
    "OtherDataTypes",
  ].map((name) => `${COLLECTED_DATA_TYPE}${name}`),
);

export const COLLECTED_DATA_PURPOSES: ReadonlySet<string> = new Set(
  [
    "ThirdPartyAdvertising",
    "DeveloperAdvertising",
    "Analytics",
    "ProductPersonalization",
    "AppFunctionality",
    "Other",
  ].map((name) => `${COLLECTED_DATA_TYPE}Purpose${name}`),
);
