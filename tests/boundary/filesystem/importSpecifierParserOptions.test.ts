import { traverseFast } from "@babel/types";
import { expect, it, vi } from "vitest";

import {
  readImportClosureSpecifiers,
  readImportSpecifiers,
} from "../../../scripts/lib/import-specifiers.mjs";

vi.mock("@babel/types", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@babel/types")>();
  return { ...actual, traverseFast: vi.fn(actual.traverseFast) };
});

it("walks only sources with nested imports", () => {
  const walk = vi.mocked(traverseFast);
  walk.mockClear();
  expect(
    readImportSpecifiers(
      'import { a } from "./a.js";\nexport * from "./b.js";\n',
    ),
  ).toEqual([
    { specifier: "./a.js", line: 1, typeOnly: false },
    { specifier: "./b.js", line: 2, typeOnly: false },
  ]);
  expect(walk).not.toHaveBeenCalled();

  expect(
    readImportSpecifiers(
      'const a = import("./a.js");\ntype B = import("./b.js").B;\nconst c = import /* note */ ("./c.js");\n',
    ).map(({ specifier, typeOnly }) => [specifier, typeOnly]),
  ).toEqual([
    ["./a.js", false],
    ["./b.js", true],
    ["./c.js", false],
  ]);
  expect(walk).toHaveBeenCalledTimes(1);

  walk.mockClear();
  expect(
    readImportClosureSpecifiers(
      'importVerifierSource("./s.mjs", import.meta.url);',
    ),
  ).toEqual({
    imports: [],
    verifierSources: [{ specifier: "./s.mjs", line: 1 }],
  });
  expect(walk).toHaveBeenCalledTimes(1);
});
