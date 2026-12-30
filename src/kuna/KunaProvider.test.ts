import { describe, expect, it } from "vitest";
import {
  BINARY_ARCHITECTURES,
  type BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import { KunaProvider } from "./KunaProvider.js";

describe("KunaProvider.inspectTargetSupport architecture admission", () => {
  const admitted: readonly string[] = ["x86_64", "arm64", "arm", "riscv"];
  const provider = new KunaProvider({}, { platform: "linux" });

  it("admits the verified families plus RISC-V and refuses every other architecture", () => {
    for (const architecture of BINARY_ARCHITECTURES) {
      const support = provider.inspectTargetSupport({
        path: "/tmp/fixture.elf",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "elf",
        architecture,
        availableArchitectures: [architecture],
      } as BinaryTarget);
      expect(support, architecture).toMatchObject(
        admitted.includes(architecture)
          ? { status: "supported" }
          : {
              status: "unsupported",
              code: "architecture_unsupported",
              reason: expect.stringContaining(architecture),
            },
      );
    }
  });
});
