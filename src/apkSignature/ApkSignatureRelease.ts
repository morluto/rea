export const APK_SIGNATURE_PROVIDER_IDENTITY = {
  id: "apk-signature",
  name: "REA APK signature reader",
  version: null,
} as const;

export const APK_SIGNATURE_LIMITS = {
  waitingScans: 8,
  v1BlockBytes: 1024 * 1024,
} as const;
