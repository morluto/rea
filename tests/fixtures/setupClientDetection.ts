import { createDoctorHostFixture } from "../../src/application/Doctor.fixture.js";
import { systemSetupHost } from "../../src/application/SetupHost.js";
import { HOST_PLATFORM } from "../../src/platform/HostPlatform.js";

export const detectClients = async (
  homeDirectory: string,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
) => {
  const host = systemSetupHost(
    createDoctorHostFixture({ homeDirectory, platform }),
    environment,
  );
  try {
    return await host.detectedClients(await host.supportedClients());
  } finally {
    const cleanup = await host.close?.();
    if (cleanup !== undefined) throw cleanup;
  }
};
