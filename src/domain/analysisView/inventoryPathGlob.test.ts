import { describe, expect, it } from "vitest";
import {
  compileInventoryPathGlob,
  inventoryPathGlobSchema,
} from "./inventoryPathGlob.js";

const matches = (glob: string, path: string) =>
  compileInventoryPathGlob(inventoryPathGlobSchema.parse(glob))(path);

describe("inventory path globs", () => {
  it.each([
    ["res/raw/a+b(1)[x].txt", "res/raw/a+b(1)[x].txt", true],
    ["res/raw/a+b(1)[x].txt", "res/raw/aab(1)x.txt", false],
    ["$^{}|\\.so", "$^{}|\\.so", true],
    ["*.so", "lib.so", true],
    ["*.so", "lib/x.so", false],
    ["*.SO", "lib.so", false],
    ["**/aba*aba", "dir/ababa", false],
    ["**/aba*aba", "dir/abaaba", true],
    ["**/é*😀.json", "dir/é😀.json", true],
    ["**/\ud83d*", "dir/😀", false],
    ["**/*\ude00", "dir/😀", false],
    ["**/*\ude00", "dir/x\ude00", true],
    ["classes?.dex", "classes2.dex", true],
    ["classes?.dex", "classes.dex", false],
    ["**/x.so", "x.so", true],
    ["**/x.so", "lib/x.so/other", false],
    ["**/a?.txt", "a😀.txt", true],
    ["**/a?.txt", "dir/nested/a😀.txt", true],
    ["**/a?.txt", "dir/a😀.txt/other.txt", false],
    ["**/**", "a", true],
    ["a/**/x.so", "a/x.so", true],
    ["a/**/x.so", "a/b/c/x.so", true],
    ["a/**", "a", false],
    ["a/**", "a/b/c", true],
    ["res/raw/**", "res/raw", false],
    ["res/raw/**", "res/raw2/x.txt", false],
    ["res/raw/**", "res/raw/sub/x.txt", true],
    ["**", "a/b", true],
    ["**", "a", true],
    ["a/**/**/x.so", "a/x.so", true],
    ["*/**", "a", false],
    ["a/**/b/c", "a/b/x/b/c", true],
    ["a/**/b/**/c", "a/b/x/b/c", true],
    ["a/**/b/**", "a/b", false],
    ["a/**/b/**", "a/b/x", true],
    ["lib/*", "lib/x/y", false],
    ["é?.txt", "é\u{1F600}.txt", true],
  ])("%s against %s is %s", (glob, path, expected) => {
    expect(matches(glob, path)).toBe(expected);
  });

  it("rejects repeated wildcard non-matches without backtracking", () => {
    const started = performance.now();
    expect(matches("*a*a*a*a*a*a*a*a*b", "a".repeat(20_000))).toBe(false);
    expect(
      matches("**/**/**/**/**/**/*a*a*a*b", Array(400).fill("aaaa").join("/")),
    ).toBe(false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it.each(["", "/abs", "a//b", "a/", "a**", "a/**b"])("refuses %j", (glob) => {
    expect(inventoryPathGlobSchema.safeParse(glob).success).toBe(false);
  });
});
