import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { RustBinaryProvider } from "../../../src/rust/RustBinaryProvider.js";
import {
  compressRustElfSectionNames,
  createRustImage,
  rustDependencyPayload,
} from "../../fixtures/rust/image.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const inspect = async (bytes: Buffer) => {
  const path = join(await createTestTempDirectory("rea-rust-"), "image.bin");
  await writeFile(path, bytes);
  return closedAfterTest(new RustBinaryProvider()).inspect({ path });
};

const inspected = async (bytes: Buffer) => {
  const result = await inspect(bytes);
  if (!result.ok) throw result.error;
  return result.value;
};

it("states whether missing dependency metadata was absent or could not be determined", async () => {
  const absent = await inspected(
    createRustImage({ format: "elf", omitSection: true }),
  );
  expect(absent.auditable_metadata).toBeNull();
  expect(absent.limitations.join("\n")).toContain(
    "does not mean the binary has no dependencies",
  );
  const unknown = await inspected(
    compressRustElfSectionNames(createRustImage({ format: "elf" }), 3),
  );
  expect(unknown.auditable_metadata).toBeNull();
  const limitations = unknown.limitations.join("\n");
  expect(limitations).toMatch(
    /section names.*unavailable.*compression type 3.*unsupported/iu,
  );
  expect(limitations).toContain(
    "The presence of .dep-v0 could not be determined",
  );
  expect(limitations).not.toContain("No .dep-v0 section was found");
});

it.each([
  [2, null],
  [4, 2],
])(
  "reads cargo-auditable revision %i with fallback revision %s",
  async (format, fallback) => {
    const report = await inspected(
      createRustImage({
        format: "elf",
        payload: rustDependencyPayload({
          format,
          packages: [
            { name: "sample", version: "0.1.0", source: "local", root: true },
          ],
        }),
      }),
    );
    expect(report.auditable_metadata?.format_version).toBe(format);
    expect(
      report.limitations.filter((text) => text.includes("format revision")),
    ).toEqual(
      fallback === null
        ? []
        : [
            expect.stringMatching(
              new RegExp(
                `highest known preceding revision \\(${String(fallback)}\\)[^]*this specific revision has not been independently verified`,
                "u",
              ),
            ),
          ],
    );
  },
);

it("separates stored and compressed sizes of a padded PE section without VirtualSize", async () => {
  const bytes = createRustImage({ format: "pe", includeRustc: false });
  bytes.writeUInt32LE(512, 152 + 36);
  bytes.writeUInt32LE(0, 264 + 8);
  bytes.writeUInt32LE(512, 264 + 16);
  const report = await inspected(bytes);
  expect(report.auditable_metadata).toMatchObject({
    file_offset: 1024,
    section_bytes: 512,
    compressed_bytes: rustDependencyPayload().length,
    packages: [{ name: "itoa" }, { name: "sample" }],
  });
  expect(report.limitations).toContainEqual(
    expect.stringContaining(
      "max_dependency_inflate_ratio=64 times the consumed compressed-stream length",
    ),
  );
});

it("refuses a WebAssembly component as an unsupported target", async () => {
  const result = await inspect(Buffer.from("0061736d0d000100", "hex"));
  if (result.ok) throw new Error("Expected a refused component");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "unsupported_target",
    details: {
      operation: "inspect_rust_binary",
      reason: expect.stringContaining("components are unsupported"),
    },
  });
});
