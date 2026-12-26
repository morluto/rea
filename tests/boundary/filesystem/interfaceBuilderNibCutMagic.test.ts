import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { analyzeInterfaceBuilderBundle } from "../../../src/artifacts/apple/InterfaceBuilderAnalysis.js";
import { decodeNibArchive } from "../../../src/artifacts/apple/NibArchive.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const MAGIC = "NIBArchive";
const CUT_LENGTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9];

const decodeFailures = async (
  files: Readonly<Record<string, Buffer>>,
): Promise<string> => {
  const bundle = await createTestTempDirectory("rea-nib-cut-magic-");
  for (const [name, bytes] of Object.entries(files))
    await writeFile(join(bundle, name), bytes);
  const result = await analyzeInterfaceBuilderBundle({
    bundlePath: bundle,
    targetSha256: "c".repeat(64),
  });
  return (
    result.limitations.find((value) =>
      value.startsWith("Some Interface Builder archives could not be decoded:"),
    ) ?? ""
  );
};

const failureOf = (bytes: Buffer): unknown => {
  try {
    decodeNibArchive(bytes);
  } catch (cause: unknown) {
    return cause;
  }
  throw new Error("Expected the NIBArchive to be refused");
};

describe("NIBArchive cut inside its magic", () => {
  it.each(CUT_LENGTHS)(
    "reports a NIBArchive magic with %i bytes at EOF as a truncated header",
    (length) => {
      expect(
        failureOf(Buffer.from(MAGIC.slice(0, length), "latin1")),
      ).toMatchObject({
        failure: {
          kind: "truncated",
          format: "nib-archive",
          detail: "NIBArchive header is truncated",
          offset: 0,
          field: "header",
          extent: { availableBytes: length, requiredBytes: 50 },
        },
      });
    },
  );

  it("names every cut magic as a truncated NIBArchive header in decode_interface_builder", async () => {
    const diagnostic = await decodeFailures(
      Object.fromEntries(
        CUT_LENGTHS.map((length) => [
          `cut-${String(length)}.nib`,
          Buffer.from(MAGIC.slice(0, length), "latin1"),
        ]),
      ),
    );
    for (const length of CUT_LENGTHS)
      expect(diagnostic).toContain(
        `cut-${String(length)}.nib: NIBArchive header is truncated`,
      );
    expect(diagnostic).not.toContain("XML");
  });

  it("keeps longer files that diverge inside the magic off the NIBArchive path", async () => {
    const files: Record<string, Buffer> = {
      "near-miss.nib": Buffer.from("NIBX", "latin1"),
    };
    for (const length of CUT_LENGTHS)
      files[`padded-${String(length)}.nib`] = Buffer.concat([
        Buffer.from(MAGIC.slice(0, length), "latin1"),
        Buffer.alloc(64 - length),
      ]);
    const diagnostic = await decodeFailures(files);
    expect(diagnostic).not.toContain("NIBArchive");
    for (const name of Object.keys(files))
      expect(diagnostic).toContain(`${name}: XML is not well-formed`);
    expect(failureOf(Buffer.from("NIBX", "latin1"))).toMatchObject({
      failure: { kind: "malformed", detail: "NIBArchive magic is invalid" },
    });
  });
});
