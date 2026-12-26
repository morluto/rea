export const childHomeEnvironment = (home: string): Record<string, string> => ({
  HOME: home,
  USERPROFILE: home,
});

const HOME_SELECTION_VARIABLES = [
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
] as const;

export const selectsChildHome = (
  environment: Readonly<Record<string, unknown>> | undefined,
): boolean =>
  environment !== undefined &&
  HOME_SELECTION_VARIABLES.some((name) => Object.hasOwn(environment, name));
