import { describe, expect, it } from "vitest";

import { inspectFirmwareMmioInputSchema } from "./firmwareMmio.js";
import { inspectFirmwareVectorTableInputSchema } from "./firmwareVectorTable.js";

describe("firmware diagnostic base addresses", () => {
  it("accepts an uppercase 0X prefix for MMIO inspection", () => {
    const input = inspectFirmwareMmioInputSchema.parse({
      path: "/tmp/fw.bin",
      architecture: "arm-thumb",
      base_address: "0X08000000",
    });
    expect(input.base_address).toBe("0X08000000");
  });

  it("accepts an uppercase 0X prefix for vector-table inspection", () => {
    const input = inspectFirmwareVectorTableInputSchema.parse({
      path: "/tmp/fw.bin",
      architecture: "armv7-m",
      base_address: "0X08000000",
    });
    expect(input.base_address).toBe("0X08000000");
  });
});
