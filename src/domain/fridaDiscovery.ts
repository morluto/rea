import { z } from "zod";

const fridaSystemParametersSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("observed"),
    os: z.strictObject({
      id: z.string(),
      name: z.string(),
      version: z.string().nullable(),
    }),
    platform: z.string(),
    arch: z.string(),
    access: z.string(),
  }),
  z.strictObject({ status: z.literal("unavailable"), reason: z.string() }),
  z.strictObject({ status: z.literal("not_queried") }),
]);

export const fridaDeviceListSchema = z.strictObject({
  binding_version: z.string().nullable(),
  devices: z.array(
    z.strictObject({
      device_id: z.string(),
      name: z.string(),
      type: z.string(),
      system_parameters: fridaSystemParametersSchema,
    }),
  ),
  cleanup_error: z.string().nullable(),
});

export const fridaProcessListSchema = z.strictObject({
  device_id: z.string(),
  processes: z.array(
    z.strictObject({
      pid: z.int().nonnegative(),
      name: z.string(),
      identifier: z.string().nullable(),
    }),
  ),
  total_processes: z.int().nonnegative().optional(),
  truncated: z.boolean().optional(),
  cleanup_error: z.string().nullable(),
});

export type FridaSystemParameters = z.infer<typeof fridaSystemParametersSchema>;
export type FridaDeviceList = z.infer<typeof fridaDeviceListSchema>;
export type FridaProcessList = z.infer<typeof fridaProcessListSchema>;
