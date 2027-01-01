import { readFile } from "node:fs/promises";

import { parse } from "@babel/parser";
import { traverseFast, type Node } from "@babel/types";
import { describe, expect, it } from "vitest";

import {
  satisfiesNodeRange,
  unsupportedRuntimeMessage,
} from "../../../scripts/lib/runtime-admission.mjs";

describe("satisfiesNodeRange", () => {
  it("admits a caret floor and later patches or minors in that major", () => {
    expect(satisfiesNodeRange("^22.23.4", "22.23.4")).toBe(true);
    expect(satisfiesNodeRange("^22.23.4", "22.23.5")).toBe(true);
    expect(satisfiesNodeRange("^22.23.4", "22.24.0")).toBe(true);
    expect(satisfiesNodeRange("^22.23.4", "22.23.3")).toBe(false);
    expect(satisfiesNodeRange("^22.23.4", "22.22.9")).toBe(false);
  });

  it("rejects a higher major under a caret and admits it under a minimum", () => {
    expect(satisfiesNodeRange("^22.23.4", "23.0.0")).toBe(false);
    expect(satisfiesNodeRange(">=22.23.4", "23.0.0")).toBe(true);
    expect(satisfiesNodeRange(">=22.23.4", "22.23.4")).toBe(true);
    expect(satisfiesNodeRange(">=22.23.4", "22.23.3")).toBe(false);
    expect(satisfiesNodeRange(">=22.23.4", "22.22.0")).toBe(false);
  });

  it("admits either clause of a union", () => {
    const range = "^22.23.4 || >=26.12.1";
    expect(satisfiesNodeRange(range, "22.23.4")).toBe(true);
    expect(satisfiesNodeRange(range, "26.12.1")).toBe(true);
    expect(satisfiesNodeRange(range, "27.0.0")).toBe(true);
    expect(satisfiesNodeRange(range, "24.0.0")).toBe(false);
    expect(satisfiesNodeRange(range, "26.12.0")).toBe(false);
  });

  it("rejects prerelease and non-release spellings", () => {
    expect(satisfiesNodeRange("^22.23.4", "22.23.4-rc.1")).toBe(false);
    expect(satisfiesNodeRange(">=22.23.4", "22.23.4-rc.1")).toBe(false);
    expect(satisfiesNodeRange("^22.23.4", "not-a-version")).toBe(false);
    expect(satisfiesNodeRange("^22.23.4", "22.23")).toBe(false);
  });

  it("admits supported releases carrying build metadata", () => {
    expect(satisfiesNodeRange("^24.22.1", "24.22.1+build.5")).toBe(true);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+vendor.1")).toBe(true);
    expect(satisfiesNodeRange(">=26.12.1", "26.12.1+vendor-2")).toBe(true);
    expect(satisfiesNodeRange("^24.22.1", "24.22.0+vendor.1")).toBe(false);
    expect(satisfiesNodeRange("^23.0.0", "24.24.0+vendor.1")).toBe(false);
  });

  it("rejects prereleases and malformed build metadata", () => {
    expect(satisfiesNodeRange("^24.22.1", "24.24.0-rc.1+vendor.1")).toBe(false);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+")).toBe(false);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+.1")).toBe(false);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+vendor..1")).toBe(false);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+vendor.")).toBe(false);
    expect(satisfiesNodeRange("^24.22.1", "24.24.0+vendor_1")).toBe(false);
  });
});

describe("the published engines range", () => {
  it("uses the supported grammar and applies engine floors and gaps with build metadata", async () => {
    const packageJson = JSON.parse(
      await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
    ) as { readonly engines?: { readonly node?: unknown } };
    const range = packageJson.engines?.node;

    if (typeof range !== "string") throw new Error("Expected a Node.js range");
    const clauses = range.split("||").map((clause) => clause.trim());
    expect(clauses.length).toBeGreaterThan(0);
    for (const clause of clauses)
      expect(clause).toMatch(/^(?:>=|\^)\d+\.\d+\.\d+$/u);
    expect(satisfiesNodeRange(range, "22.23.4+vendor.1")).toBe(true);
    expect(satisfiesNodeRange(range, "22.23.3+vendor.1")).toBe(false);
    expect(satisfiesNodeRange(range, "25.0.0+vendor.1")).toBe(false);
  });
});

describe("unsupportedRuntimeMessage", () => {
  const range = "^22.23.4 || >=26.12.1";

  it("tells someone on an older Bun which Bun release to install", () => {
    const message = unsupportedRuntimeMessage(range, "26.3.0", "1.4.5");
    expect(message).toContain(
      "REA requires Bun 1.5.0 or later; this is Bun 1.4.5.",
    );
    expect(message).toContain("`bun upgrade`");
    expect(message).not.toContain("Node.js 26.3.0");
  });

  it("names the running release on Node.js", () => {
    const message = unsupportedRuntimeMessage(range, "20.9.0");
    expect(message).toContain("this process runs Node.js 20.9.0.");
    expect(message).not.toContain("Bun");
  });

  it("accepts a supported release on either runtime", () => {
    expect(unsupportedRuntimeMessage(range, "26.12.1", "1.5.0")).toBe(
      undefined,
    );
    expect(unsupportedRuntimeMessage(range, "22.23.4")).toBe(undefined);
  });
});

const newerSyntax = (node: Node): string | undefined => {
  switch (node.type) {
    case "AwaitExpression":
    case "OptionalMemberExpression":
    case "OptionalCallExpression":
    case "ClassProperty":
    case "ClassPrivateProperty":
    case "ClassPrivateMethod":
    case "StaticBlock":
      return node.type;
    case "LogicalExpression":
      return node.operator === "??" ? node.operator : undefined;
    case "AssignmentExpression":
      return ["??=", "||=", "&&="].includes(node.operator)
        ? node.operator
        : undefined;
    case "ImportDeclaration":
      return (node.attributes ?? []).length > 0
        ? "import attributes"
        : undefined;
    case "ImportExpression":
      return node.options ? "import attributes" : undefined;
    default:
      return undefined;
  }
};

const newerSyntaxIn = async (entry: URL): Promise<readonly string[]> => {
  const found: string[] = [];
  const pending = [entry];
  const visited = new Set<string>();
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    const { href } = file;
    if (visited.has(href)) continue;
    visited.add(href);
    const { program } = parse(await readFile(file, "utf8"), {
      sourceType: "module",
    });
    traverseFast(program, (node) => {
      const syntax = newerSyntax(node);
      if (syntax !== undefined) found.push(syntax);
      if (
        node.type === "ImportDeclaration" &&
        node.source.value.startsWith(".")
      )
        pending.push(new URL(node.source.value, href));
    });
  }
  return found;
};

describe("the files an unsupported runtime loads before it is refused", () => {
  const script = (path: string) =>
    new URL(`../../../scripts/${path}`, import.meta.url);

  it("stay parseable by Node.js 12", async () => {
    expect(await newerSyntaxIn(script("rea.mjs"))).toEqual([]);
  });

  it("are checked by a scan that recognizes the later syntax of the dispatcher", async () => {
    expect(await newerSyntaxIn(script("lib/cli-dispatch.mjs"))).toContain(
      "AwaitExpression",
    );
  });
});
