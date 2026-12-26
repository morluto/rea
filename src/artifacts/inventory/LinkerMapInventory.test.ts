import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../../tests/fixtures/artifactInventory.js";

const SOURCE_MAP = JSON.stringify({
  version: 3,
  sources: ["app.ts"],
  names: [],
  mappings: "AAAA",
});
const LLD_MAP =
  "Address  Size     Align Out     In      Symbol\n00001000 00000010     1 .text\n";
const GNU_LD_MAP =
  "\nMerging program properties\n\nMemory Configuration\n\nName             Origin             Length             Attributes\n";

const temporaryDirectory = () => createTestTempDirectory("rea-linker-map-");

const inventoryMap = async (content: string | Uint8Array) => {
  const root = await temporaryDirectory();
  await mkdir(join(root, "release"));
  await writeFile(join(root, "release", "app"), "program");
  await writeFile(join(root, "release", "app.map"), content);
  const { occurrences, edges } = await scanCanonicalArtifactInventory(root);
  const map = occurrences.find(
    ({ logical_path }) => logical_path === "release/app.map",
  );
  return {
    kind: map?.artifact_kind,
    format: map?.artifact_format,
    relation: edges.find(
      ({ occurrence_id }) => occurrence_id === map?.occurrence_id,
    )?.relation,
  };
};

it.each([
  ["an LLD", LLD_MAP],
  ["a GNU ld", GNU_LD_MAP],
  ["a UTF-16", Buffer.from(`\ufeff${LLD_MAP}`, "utf16le")],
  ["a Latin-1", Buffer.from(`Archive caf\u00e9.o\n`, "latin1")],
])("does not link %s map to a program as its source map", async (_, map) => {
  expect(await inventoryMap(map)).toEqual({
    kind: "resource",
    format: "file",
    relation: "contains",
  });
});

it.each([
  ["a source map", SOURCE_MAP],
  ["a source map after white space", `\n  ${SOURCE_MAP}`],
  ["a framed source map", `)]}'\n${SOURCE_MAP}`],
  ["a source map with a byte order mark", `\ufeff${SOURCE_MAP}`],
  ["a cut source map", SOURCE_MAP.slice(0, 20)],
  ["a framing line cut after the first byte", ")"],
  ["a framing line cut after the second byte", ")]"],
  ["a framing line cut after the third byte", ")]}"],
  ["a framing line cut before its newline", ")]}'"],
  ["a cut framing line after a byte order mark", "\ufeff)]"],
  ["an empty map", ""],
])("keeps the link for %s", async (_, map) => {
  expect(await inventoryMap(map)).toEqual({
    kind: "source-map",
    format: "source-map",
    relation: "maps-source",
  });
});

it.each([
  { name: "linker map", content: LLD_MAP, kind: "resource", format: "file" },
  {
    name: "source map",
    content: SOURCE_MAP,
    kind: "source-map",
    format: "source-map",
  },
])("describes a directly opened $name by its content", async (scenario) => {
  const { content, kind, format } = scenario;
  const path = join(await temporaryDirectory(), "app.map");
  await writeFile(path, content);

  const { occurrences } = await scanCanonicalArtifactInventory(path);
  expect(occurrences).toMatchObject([
    { artifact_kind: kind, artifact_format: format },
  ]);
});
