import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { readGhidraLanguageCatalog } from "../../../src/ghidra/GhidraLanguageCatalog.js";
import { catalogLanguage } from "../../fixtures/ghidraLanguageCatalog.js";
import { simulatedLanguageModule } from "../../../src/ghidra/GhidraInstallation.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const xml = `<language_definitions>
  <!-- <language id="commented"><compiler id="commented"/></language> -->
  <language id='toy:LE:32:default' description="�">
    <description><![CDATA[<compiler id="not-a-compiler"/>]]></description>
    <!-- <compiler id="commented"/> -->
    <compiler id='def&#97;ult' name='Default &amp; Standard'/>
  </language>
</language_definitions>`;
const languageDirectory = async () => {
  const root = await createTestTempDirectory("rea-ghidra-xml-encoding-");
  const directory = await simulatedLanguageModule(
    root,
    "Ghidra/Processors/toy",
  );
  return { root, directory };
};

it("reads independent unsigned, UTF-8 BOM and UTF-16 BOM definitions together", async () => {
  const { root, directory } = await languageDirectory();
  const named = (id: string) =>
    xml.replace("toy:LE:32:default", `${id}:LE:32:default`);
  const files = {
    "plain.ldefs": Buffer.from(named("unsigned")),
    "utf8.ldefs": Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('<?xml version="1.0" encoding="UTF-8"?>' + named("utf8")),
    ]),
    "wide.ldefs": Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-16"?>' + named("utf16"),
        "utf16le",
      ),
    ]),
  };
  for (const [name, bytes] of Object.entries(files))
    await writeFile(join(directory, name), bytes);
  // Each digest covers its file's bytes, byte-order mark included.
  const entry = (id: string, name: keyof typeof files) =>
    catalogLanguage(`${id}:LE:32:default`, join(directory, name), files[name], [
      { id: "default", spec: null },
    ]);
  const catalog = await readGhidraLanguageCatalog(
    root,
    new ArtifactResourceScope(),
  );
  expect(catalog.definitions).toEqual([
    entry("unsigned", "plain.ldefs"),
    entry("utf8", "utf8.ldefs"),
    entry("utf16", "wide.ldefs"),
  ]);
});

it.each([
  {
    name: "malformed UTF-8",
    bytes: Buffer.concat([
      Buffer.from('<language_definitions description="'),
      Buffer.from([0xff]),
      Buffer.from(
        '"><language id="toy:LE:32:default"/></language_definitions>',
      ),
    ]),
    expectedError: { reason: "invalid-bytes" },
  },
  {
    name: "encoding mismatch",
    bytes: Buffer.from('<?xml version="1.0" encoding="UTF-16"?>' + xml),
    expectedError: { reason: "encoding-mismatch" },
  },
  {
    name: "malformed XML alongside U+FFFD",
    bytes: Buffer.from(xml.replace("id='toy:LE:32:default'", "id=unquoted")),
    expectedError: { _tag: "ParseFailureError", kind: "malformed" },
  },
  {
    name: "a valid XML document with the wrong root",
    bytes: Buffer.from('<other><language id="toy:LE:32:default"/></other>'),
    expectedError: {
      kind: "malformed",
      message: "Expected Ghidra language_definitions XML root",
    },
  },
])(
  "preserves the failure for $name at the language-file byte boundary",
  async ({ bytes, expectedError }) => {
    const { root, directory } = await languageDirectory();
    const path = join(directory, "toy.ldefs");
    await writeFile(path, bytes);
    await expect(
      readGhidraLanguageCatalog(root, new ArtifactResourceScope()),
    ).rejects.toMatchObject({
      code: "language_definition_invalid",
      detail: { path },
      cause: expectedError,
    });
  },
);
