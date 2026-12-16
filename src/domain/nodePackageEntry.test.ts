import { describe, expect, it } from "vitest";

import {
  packageExportMembers,
  resolveEntryPoint,
  resolveNodeFileEntry,
  NODE_FILE_CANDIDATES,
  NODE_INDEX_CANDIDATES,
} from "./nodePackageEntry.js";

describe("resolveEntryPoint", () => {
  it("returns the first candidate present among the members", () => {
    const members = new Set(["a.json", "a.node"]);
    expect(resolveEntryPoint("a", NODE_FILE_CANDIDATES, members)).toEqual({
      path: "a.json",
      present: true,
    });
  });

  it("reports the declared path unresolved when no candidate matches", () => {
    expect(resolveEntryPoint("a", NODE_INDEX_CANDIDATES, new Set())).toEqual({
      path: "a",
      present: false,
    });
  });
});

describe("resolveNodeFileEntry", () => {
  it("prefers an exact file over an extension or an index", () => {
    const members = new Set(["lib", "lib.js", "lib/index.js"]);
    expect(resolveNodeFileEntry("lib", members)).toEqual({
      path: "lib",
      present: true,
    });
  });

  it("adds an extension before trying a directory index", () => {
    expect(
      resolveNodeFileEntry("app", new Set(["app.js", "app/index.js"])),
    ).toEqual({ path: "app.js", present: true });
  });

  it("falls back to the directory index when the file is absent", () => {
    expect(resolveNodeFileEntry("lib", new Set(["lib/index.node"]))).toEqual({
      path: "lib/index.node",
      present: true,
    });
  });

  it("returns the declared path unresolved when the member is absent", () => {
    expect(resolveNodeFileEntry("missing", new Set(["other.js"]))).toEqual({
      path: "missing",
      present: false,
    });
  });
});

describe("packageExportMembers", () => {
  const read = (value: unknown, limits = { maxMembers: 64, maxDepth: 8 }) =>
    packageExportMembers(value, limits);
  const members = (value: unknown) => [...read(value).members];

  // Each outcome was observed from Node 24.22.1 resolving the same manifest.
  it.each([
    ["an empty default", { default: {}, node: "./z.js" }, ["z.js"]],
    [
      "an unmatched default",
      { default: { browser: "./a.js" }, node: "./z.js" },
      ["a.js", "z.js"],
    ],
    [
      "an array of unmatched defaults",
      { default: [{}], node: "./z.js" },
      ["z.js"],
    ],
  ])("keeps the branch after %s, which Node moves past", (_, value, expected) =>
    expect(members(value)).toEqual(expected),
  );

  it.each([
    ["a path", { default: "./a.js", node: "./z.js" }, ["a.js"]],
    [
      "a nested default path",
      { default: { default: "./a.js" }, node: "./z.js" },
      ["a.js"],
    ],
    ["null", { default: null, node: "./z.js" }, []],
    ["an empty array", { default: [], node: "./z.js" }, []],
    ["an invalid target", { default: "a.js", node: "./z.js" }, []],
  ])("drops the branch after a default of %s", (_, value, expected) =>
    expect(members(value)).toEqual(expected),
  );

  it.each([
    ["a path", ["./a.js", "./z.js"], ["a.js"]],
    ["null", [null, "./z.js"], ["z.js"]],
    ["a target without ./", ["a.js", "./z.js"], ["z.js"]],
    ["a node_modules target", ["./node_modules/a.js", "./z.js"], ["z.js"]],
    ["an escaping target", ["./../a.js", "./z.js"], ["z.js"]],
    ["an encoded escape", ["./%2e%2e/a.js", "./z.js"], ["z.js"]],
    [
      "a condition that may not match",
      [{ browser: "./a.js" }, "./z.js"],
      ["a.js", "z.js"],
    ],
  ])("reads an array that starts with %s", (_, value, expected) =>
    expect(members(value)).toEqual(expected),
  );

  it("exposes every subpath and names members as Node's URL does", () => {
    expect(
      members({
        ".": "./index.js",
        "./spaced": "./lib%20x.js",
        "./query": "./q.js?v=1",
        "./hidden": null,
      }),
    ).toEqual(["index.js", "lib x.js", "q.js"]);
  });

  it.each([
    [
      "ruled out by an earlier sibling",
      { a: "./real.js", default: { a: "./decoy.js", b: "./b.js" } },
      ["real.js", "b.js"],
    ],
    [
      "already active above",
      { a: { a: "./real.js", default: "./decoy.js" } },
      ["real.js"],
    ],
    [
      "that may still be active after an unmatched branch",
      { a: { b: "./b.js" }, default: { a: "./a.js" } },
      ["b.js", "a.js"],
    ],
    [
      "in a separate subpath",
      { ".": { a: "./one.js" }, "./two": { a: "./two.js" } },
      ["one.js", "two.js"],
    ],
  ])("follows a repeated condition %s", (_, value, expected) =>
    expect(members(value)).toEqual(expected),
  );

  it("reads a nested key starting with a dot as a condition", () => {
    // `node --conditions=.debug` selects z.js; without it Node selects a.js.
    expect(members({ ".": { ".debug": "./z.js", default: "./a.js" } })).toEqual(
      ["z.js", "a.js"],
    );
  });

  it("leaves a pattern target unresolved instead of naming a literal *", () => {
    expect(read({ "./*": "./dist/*.js" })).toMatchObject({
      members: new Set(),
      unresolvedPattern: true,
    });
  });

  it.each([
    ["an exact key", { ".": "./a*.js" }],
    ["the whole value", "./a*.js"],
  ])("names a literal * member for %s", (_, value) =>
    expect(read(value)).toMatchObject({
      members: new Set(["a*.js"]),
      unresolvedPattern: false,
    }),
  );

  it("names the fixed target of a pattern key but not of a key no request matches", () => {
    expect(
      members({
        "./*": "./any.js",
        "./folder/": "./folder-decoy.js",
        "./*/*": "./stars-decoy.js",
      }),
    ).toEqual(["any.js"]);
  });

  it.each([
    ["mixed subpath and condition keys", { ".": "./a.js", node: "./b.js" }],
    ["a numeric condition key", { 0: "./a.js", node: "./b.js" }],
  ])("exposes nothing from %s", (_, value) =>
    expect(read(value)).toMatchObject({
      members: new Set(),
      invalidConfiguration: true,
    }),
  );

  it("reports the limit that stopped the walk", () => {
    const value = { a: "./a.js", b: { c: "./c.js" } };
    expect(read(value, { maxMembers: 1, maxDepth: 8 })).toMatchObject({
      members: new Set(["a.js"]),
      memberLimitReached: true,
      depthLimitReached: false,
    });
    expect(read(value, { maxMembers: 64, maxDepth: 1 })).toMatchObject({
      members: new Set(["a.js"]),
      memberLimitReached: false,
      depthLimitReached: true,
    });
  });

  it("keeps a branch whose earlier default is too deep to read", () => {
    expect(
      members({ default: { default: { default: "./a.js" } }, node: "./z.js" }),
    ).toEqual(["a.js"]);
    expect([
      ...read(
        { default: { default: { default: "./a.js" } }, node: "./z.js" },
        { maxMembers: 64, maxDepth: 2 },
      ).members,
    ]).toEqual(["z.js"]);
  });
});
