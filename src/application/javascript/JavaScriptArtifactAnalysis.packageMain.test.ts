import { expect, it } from "vitest";

import { analyzeArtifactFiles } from "../../../tests/fixtures/javascriptArtifactAnalysis.js";
import { inventorySource } from "../../../tests/fixtures/javascriptWorkerSource.js";

const analyzeJson = async (
  text: string | null,
  kind: "package-json" | "json",
) => {
  const bytes = Buffer.byteLength(text ?? "");
  const { analysis } = await analyzeArtifactFiles({
    files: [
      {
        ...inventorySource(
          kind === "package-json" ? "app/package.json" : "settings.json",
        ),
        kind,
        bytes,
        text:
          text === null
            ? { included: false, reason: "invalid-utf8" }
            : { included: true, value: text },
      },
    ],
    unavailable_relevant_files: [],
    containers: [],
    text_bytes_read: bytes,
    invalid_utf8_files: text === null ? 1 : 0,
  });
  return analysis;
};

const packageObservation = async (text: string | null) =>
  (await analyzeJson(text, "package-json")).packages[0];

it("retains declared package metadata and normal defaults", async () => {
  const absent = await packageObservation("{}");
  const declared = await packageObservation(
    '{"name":"source-name","version":"1.0.0","main":null,"browser":"source-browser.cjs"}',
  );
  expect(absent).toMatchObject({
    status: "included",
    name: null,
    version: null,
    main: null,
    main_status: "default",
    main_entrypoint: "",
    renderer_entrypoint: null,
  });
  expect(absent?.renderer_declarations).toEqual({});
  expect(declared).toMatchObject({
    status: "included",
    name: "source-name",
    version: "1.0.0",
    main: null,
    main_status: "invalid",
    main_entrypoint: "",
    renderer_declarations: { browser: "source-browser.cjs" },
    renderer_entrypoint: { field: "browser", path: "source-browser.cjs" },
  });
});

const nonString = { status: "non-string" };
const entries = {
  renderer: "renderer.js",
  browser: "browser.js",
  module: "module.js",
};
it.each([
  { fields: entries, declarations: entries, field: "renderer" },
  {
    fields: { ...entries, renderer: false },
    declarations: { ...entries, renderer: nonString },
    field: "browser",
  },
  {
    fields: { ...entries, renderer: "", browser: {} },
    declarations: { ...entries, renderer: "", browser: nonString },
    field: "module",
  },
] as const)(
  "keeps simultaneous renderer declarations separate from selected $field provenance",
  async ({ fields, declarations, field }) => {
    const observation = await packageObservation(JSON.stringify(fields));
    expect(observation?.renderer_declarations).toEqual(declarations);
    expect(observation?.renderer_entrypoint).toEqual({
      field,
      path: entries[field],
    });
  },
);

it.each(["false", "123", "1e400", "{}", "[]"])(
  "keeps non-string main %s distinct from default launch",
  async (main) => {
    expect(await packageObservation(`{"main":${main}}`)).toMatchObject({
      status: "included",
      main: null,
      main_status: "invalid",
      main_entrypoint: "",
    });
  },
);

it("retains valid numeric overflow as an ordinary JSON module", async () => {
  const analysis = await analyzeJson("1e400", "json");
  expect(analysis.json_modules).toMatchObject([
    { status: "included", top_level_keys: [] },
  ]);
});

it.each([
  ['{"main":""}', "default", ""],
  ['{"main":"main.cjs"}', "declared", "main.cjs"],
  ['{"main":"sub\\\\main.cjs"}', "declared", "sub\\main.cjs"],
  ['{"main":"C:main.cjs"}', "declared", "C:main.cjs"],
] as const)(
  "preserves package launch declarations from %s",
  async (text, status, entry) => {
    expect(await packageObservation(text)).toMatchObject({
      status: "included",
      main_status: status,
      main_entrypoint: entry,
    });
  },
);

it.each([null, "{", "null", "[]", "[{}]", "123", "1e400", '"root"', "false"])(
  "keeps unreadable or malformed metadata %j out of launch fallback",
  async (text) => {
    expect(await packageObservation(text)).toMatchObject({
      status: text === null ? "unavailable" : "invalid",
      main: null,
      main_status: "unavailable",
      main_entrypoint: null,
      renderer_declarations: null,
      renderer_entrypoint: null,
    });
  },
);
