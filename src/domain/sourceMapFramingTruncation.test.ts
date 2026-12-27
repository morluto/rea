import { expect, it } from "vitest";

import {
  inspectLocalSourceMapDeclarations,
  inspectSourceMap,
  inspectSourceMapSourceContent,
} from "./sourceMapFormat.js";

const cut = ")]}'";
const truncated = {
  kind: "truncated",
  format: "source-map",
  field: "header",
  extent: { availableBytes: 4, requiredBytes: 5 },
};

it("reports a source-map framing prefix cut before its line terminator as truncated", () => {
  expect(inspectSourceMapSourceContent(cut)).toMatchObject({
    embedded: false,
    complete: false,
    failure: { failure: truncated },
  });
  expect(() => inspectSourceMap(cut)).toThrow(
    expect.objectContaining({
      _tag: "ParseFailureError",
      failure: expect.objectContaining(truncated),
    }),
  );
  expect(inspectLocalSourceMapDeclarations(cut).limitations).toEqual([
    "Source map framing prefix is truncated before its line terminator.",
  ]);
  expect(inspectSourceMapSourceContent(")]}'\n{")).toMatchObject({
    embedded: false,
    complete: false,
    failure: { failure: { kind: "malformed", format: "source-map" } },
  });
  expect(inspectLocalSourceMapDeclarations(")]}'\n{").limitations).toEqual([
    "Source map is not valid JSON.",
  ]);
});
