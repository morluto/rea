import type { Device } from "frida";
import { z } from "zod";

import type { FridaSystemParameters } from "../ports/frida/FridaInstrumentationPort.js";

const reportedParametersSchema = z.object({
  os: z.object({
    id: z.string(),
    name: z.string(),
    version: z.string().optional(),
  }),
  platform: z.string(),
  arch: z.string(),
  access: z.string(),
});

export const queryFridaSystemParameters = async (
  device: Device,
  describeFailure: (cause: unknown) => string,
): Promise<FridaSystemParameters> => {
  try {
    const reported = reportedParametersSchema.safeParse(
      await device.querySystemParameters(),
    );
    if (!reported.success)
      return {
        status: "unavailable",
        reason: `Frida returned unexpected system parameters: ${z.prettifyError(reported.error)}`,
      };
    const { os, platform, arch, access } = reported.data;
    return {
      status: "observed",
      os: { id: os.id, name: os.name, version: os.version ?? null },
      platform,
      arch,
      access,
    };
  } catch (cause: unknown) {
    return { status: "unavailable", reason: describeFailure(cause) };
  }
};
