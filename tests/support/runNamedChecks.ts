export const runNamedChecks = (
  checks: Readonly<Record<string, () => void>>,
): void => {
  for (const [name, check] of Object.entries(checks))
    try {
      check();
    } catch (error: unknown) {
      console.error(name, error);
      process.exitCode = 1;
    }
};
