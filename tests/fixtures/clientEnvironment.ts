import { vi } from "vitest";

import { CLIENT_LOCATION_ENVIRONMENT } from "../../scripts/verify-package-home.mjs";

export const clearClientLocationEnvironment = (): void => {
  for (const name of [...CLIENT_LOCATION_ENVIRONMENT, "npm_command"])
    vi.stubEnv(name, undefined);
};
