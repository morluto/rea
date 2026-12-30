export const DESKTOP_BUILD_PROVIDER_ID = "desktop_build";

export const DOCTOR_PROVIDER_IDS = [
  "hopper",
  "ghidra",
  "ida",
  "binary-ninja",
  "jadx",
  "kuna",
  "binary-ninja-headless",
  DESKTOP_BUILD_PROVIDER_ID,
] as const;

export type DoctorProviderId = (typeof DOCTOR_PROVIDER_IDS)[number];

const DOCTOR_PROVIDER_ID_SET: ReadonlySet<string> = new Set(
  DOCTOR_PROVIDER_IDS,
);

export const isDoctorProviderId = (
  providerId: string,
): providerId is DoctorProviderId => DOCTOR_PROVIDER_ID_SET.has(providerId);

export const isDesktopBuildCheck = (name: string): boolean =>
  name.startsWith(`${DESKTOP_BUILD_PROVIDER_ID}-`);
