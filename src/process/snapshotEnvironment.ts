export const environmentKey = (
  name: string,
  platform: NodeJS.Platform,
): string => (platform === "win32" ? name.toUpperCase() : name);

export const mergeEnvironmentOverrides = <T>(
  existing: Readonly<Record<string, T>>,
  overrides: Readonly<Record<string, T>>,
  platform: NodeJS.Platform,
): Readonly<Record<string, T>> => {
  const selected = new Map<string, readonly [string, T]>();
  for (const layer of [existing, overrides])
    for (const [key, value] of Object.entries(layer))
      selected.set(environmentKey(key, platform), [key, value]);
  return Object.freeze(Object.fromEntries(selected.values()));
};

export const omitEnvironmentSettings = <T>(
  environment: Readonly<Record<string, T>>,
  settings: ReadonlySet<string> | undefined,
): Readonly<Record<string, T>> =>
  settings === undefined || settings.size === 0
    ? environment
    : Object.fromEntries(
        Object.entries(environment).filter(([name]) => !settings.has(name)),
      );

export const snapshotEnvironment = <T extends string | undefined>(
  environment: Readonly<Record<string, T>>,
  platform: NodeJS.Platform,
): Readonly<Record<string, T>> => {
  const selected = mergeEnvironmentOverrides({}, environment, platform);
  if (platform !== "win32") return selected;
  return Object.freeze(
    Object.fromEntries(
      Object.entries(selected)
        .map(([key, value]) => [environmentKey(key, platform), value] as const)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    ),
  );
};
