import { expect, it } from "vitest";

import { verifiedCommentRemovals } from "../../../scripts/ci/comment-removals.mjs";

const paths = ["src/example.ts"];

const verify = (before: string, after: string) =>
  verifiedCommentRemovals(
    {
      changedFiles: () => paths,
      readFiles: (revision: string, files: readonly string[]) =>
        new Map(
          files.map((file) => [file, revision === "base" ? before : after]),
        ),
    },
    "base",
    "merge",
    paths,
  );

it.each([
  {
    name: "repeated LF",
    before: "// Explain the contract.\n\n\nexport const value = 1;\n",
    after: "export const value = 1;\n",
  },
  {
    name: "repeated CRLF",
    before: "// Explain the contract.\r\n\r\n\r\nexport const value = 1;\r\n",
    after: "export const value = 1;\r\n",
  },
  {
    name: "one of two LF",
    before: "// Explain the contract.\n\n\nexport const value = 1;\n",
    after: "\nexport const value = 1;\n",
  },
  {
    name: "one of two CRLF",
    before: "// Explain the contract.\r\n\r\n\r\nexport const value = 1;\r\n",
    after: "\r\nexport const value = 1;\r\n",
  },
])(
  "recognizes prose removal with $name blank lines after it",
  ({ before, after }) => {
    expect(verify(before, after)).toBe(true);
  },
);

it("keeps the normal plan when only blank lines disappear", () => {
  expect(
    verify("\n\nexport const value = 1;\n", "export const value = 1;\n"),
  ).toBe(false);
});
