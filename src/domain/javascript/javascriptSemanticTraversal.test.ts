import * as t from "@babel/types";
import { expect, it } from "vitest";

import { parseJavaScriptSource } from "./javascriptSourceParser.js";
import { traverseJavaScriptAst } from "./javascriptSemanticTraversal.js";

it("reuses one ancestor reader and snapshot while entering each node", () => {
  const parsed = parseJavaScriptSource("const value = left + right;");
  if (parsed === null) throw new Error("Expected parsed source");
  const readers = new Set<() => readonly t.Node[]>();
  let identifiers = 0;
  traverseJavaScriptAst(parsed.program, {
    enter(node, parent, readAncestors) {
      readers.add(readAncestors);
      if (!t.isIdentifier(node)) return;
      identifiers += 1;
      const first = readAncestors();
      const second = readAncestors();
      expect(second).toBe(first);
      expect(first.at(-1)).toBe(parent);
    },
  });
  expect(identifiers).toBe(3);
  expect(readers.size).toBe(1);
});

it("returns live ancestor copies when a saved reader is called outside enter", () => {
  const parsed = parseJavaScriptSource("const value = left + right;");
  if (parsed === null) throw new Error("Expected parsed source");
  let saved: (() => readonly t.Node[]) | undefined;
  let exitReads = 0;
  traverseJavaScriptAst(parsed.program, {
    enter(node, _parent, readAncestors) {
      if (t.isIdentifier(node) && saved === undefined) saved = readAncestors;
    },
    exit(node) {
      if (!saved || !t.isIdentifier(node)) return;
      const first = saved();
      const second = saved();
      expect(first).not.toBe(second);
      expect(first.at(-1)).toBe(node);
      expect(second).toEqual(first);
      exitReads += 1;
    },
  });
  expect(exitReads).toBe(3);
  expect(saved?.()).toEqual([]);
});
