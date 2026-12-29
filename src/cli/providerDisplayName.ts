const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  "binary-ninja": "Binary Ninja",
  desktop_build: "Desktop build host",
  ida: "IDA",
  jadx: "JADX",
};

export const providerDisplayName = (id: string): string =>
  PROVIDER_DISPLAY_NAMES[id] ??
  (id.length === 0 ? id : `${id[0]?.toUpperCase() ?? ""}${id.slice(1)}`);
