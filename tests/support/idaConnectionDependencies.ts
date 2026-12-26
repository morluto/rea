import type { IdaMcpConnectionDependencies } from "../../src/ida/IdaMcpConnection.js";
import { HOST_PLATFORM } from "../../src/platform/HostPlatform.js";

export const idaConnectionDependencies = (
  overrides: Partial<IdaMcpConnectionDependencies> = {},
): IdaMcpConnectionDependencies => ({
  platform: HOST_PLATFORM.platform,
  ...overrides,
});
