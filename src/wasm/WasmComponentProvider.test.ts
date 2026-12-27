import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { representativeComponent } from "./WasmComponentBinary.fixture.js";
import { WasmComponentProvider } from "./WasmComponentProvider.js";

const decoded = vi.hoisted(() => ({
  abort: undefined as (() => void) | undefined,
}));

vi.mock("./WasmComponentDecoder.js", async (load) => {
  const module = await load<typeof import("./WasmComponentDecoder.js")>();
  return {
    ...module,
    decodeWasmComponent: (
      ...input: Parameters<typeof module.decodeWasmComponent>
    ) => {
      decoded.abort?.();
      return module.decodeWasmComponent(...input);
    },
  };
});

it.each([
  ["a string", "cancelled after verified read"],
  ["NaN", Number.NaN],
  [
    "an analysis error",
    new AnalysisOutputError("fixture", "opaque caller reason"),
  ],
])(
  "keeps the verified file snapshot when cancelled with %s at the decode boundary",
  async (_label, reason) => {
    const directory = await createTestTempDirectory(
      "rea-wasm-component-cancel-",
    );
    const path = join(directory, "component.wasm");
    const source = representativeComponent();
    await writeFile(path, source);
    const provider = new WasmComponentProvider();
    const controller = new AbortController();
    decoded.abort = () => controller.abort(reason);
    try {
      const result = await provider.inspect(
        { path },
        { signal: controller.signal },
      );
      if (result.ok)
        throw new Error("Expected cancellation after the snapshot");
      expect(result.error.cause).toBe(reason);
      if (reason instanceof AnalysisOutputError)
        expect(reason.partialObservation).toBeUndefined();
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "cancelled",
        details: {
          partial_observation: {
            kind: "file-snapshot-hash",
            path,
            sha256: createHash("sha256").update(source).digest("hex"),
            bytes: source.length,
          },
        },
      });
    } finally {
      decoded.abort = undefined;
      await provider.close();
    }
  },
);
