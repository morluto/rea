import { expect, it } from "vitest";
import { inspectKernelBuildConfigInputSchema } from "./kernelBuildConfig.js";

it("applies default kernel build config budgets", () => {
  expect(
    inspectKernelBuildConfigInputSchema.parse({ path: "/artifacts/vmlinux" }),
  ).toMatchObject({
    max_file_bytes: 67108864,
    max_entries: 16384,
    max_config_bytes: 4194304,
    max_payload_bytes: 134217728,
    offset: 0,
    limit: 256,
  });
});
