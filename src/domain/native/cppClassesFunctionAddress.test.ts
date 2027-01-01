import { describe, expect, it } from "vitest";

import { inspectCppClassesInputSchema } from "./cppClasses.js";

describe("inspect_cpp_classes function_address", () => {
  it("accepts an uppercase 0X prefix and keeps the address digits", () => {
    for (const address of ["0x1c5a0", "0X1c5a0", "0X1C5A0"])
      expect(
        inspectCppClassesInputSchema.parse({
          path: "/tmp/app.exe",
          function_address: address,
        }).function_address,
      ).toBe(address);
  });

  it("keeps the 1-16 hex digit width and the prefix requirement", () => {
    for (const address of [
      "0x",
      "0X",
      "1c5a0",
      "0x1234567890abcdef0",
      "0X1234567890abcdef0",
      "0x1c5a0g",
    ])
      expect(
        inspectCppClassesInputSchema.safeParse({
          path: "/tmp/app.exe",
          function_address: address,
        }).success,
      ).toBe(false);
  });
});
