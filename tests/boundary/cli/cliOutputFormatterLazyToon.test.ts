import { expect, it, vi } from "vitest";

it("formats JSON without loading the TOON encoder", async () => {
  vi.resetModules();
  vi.doMock("@toon-format/toon", () => {
    throw new Error("The TOON encoder loaded while formatting JSON");
  });
  try {
    const { formatCliOutput } =
      await import("../../../src/cli/cliOutputFormatter.js");
    expect(formatCliOutput({ value: 1 }, "json")).toBe('{\n  "value": 1\n}');
  } finally {
    vi.doUnmock("@toon-format/toon");
  }
});
