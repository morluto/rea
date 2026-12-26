import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "./BinaryTargetResolver.js";

const openMap = async (content: string) => {
  const root = await createTestTempDirectory("rea-map-target-");
  const path = join(root, "app.map");
  await writeFile(path, content);
  return parseBinaryTarget(path);
};

it.each(["Archive member included\n", ")]x"])(
  "refuses non-source-map text as an unsupported format (%j)",
  async (content) => {
    expect(await openMap(content)).toMatchObject({
      ok: false,
      error: { constraint: "file_format_rejected" },
    });
  },
);

it("opens a source map by its name", async () => {
  expect(await openMap('{"version":3}')).toMatchObject({
    ok: true,
    value: { kind: "artifact", format: "source-map" },
  });
});

it.each([")", ")]", ")]}", ")]}'"])(
  "opens a source map cut inside its framing line (%j)",
  async (content) => {
    expect(await openMap(content)).toMatchObject({
      ok: true,
      value: { kind: "artifact", format: "source-map" },
    });
  },
);
