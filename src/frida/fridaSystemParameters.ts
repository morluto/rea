import type { Device } from "frida";
import { z } from "zod";

import { errorMessage } from "../kernel/errorMessage.js";
import type { FridaSystemParameters } from "../ports/frida/FridaInstrumentationPort.js";

const DEBUG_STUB_DEVICE_ID = "barebone";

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
  redact: (text: string) => string,
): Promise<FridaSystemParameters> => {
  if (device.id === DEBUG_STUB_DEVICE_ID)
    return {
      status: "unavailable",
      reason:
        "REA does not query a debug stub, because connecting can pause its target.",
    };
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
      os: {
        id: redact(os.id),
        name: redact(os.name),
        version: os.version === undefined ? null : redact(os.version),
      },
      platform: redact(platform),
      arch: redact(arch),
      access: redact(access),
    };
  } catch (cause: unknown) {
    return { status: "unavailable", reason: redact(errorMessage(cause)) };
  }
};
