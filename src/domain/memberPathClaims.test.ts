import { describe, expect, it } from "vitest";

import { MEMBER_PATH_SEGMENTS, MemberPathClaims } from "./memberPathClaims.js";

const claimAll = (names: readonly string[], maxDirectories?: number) => {
  const claims = new MemberPathClaims(maxDirectories);
  return names.map((name) => claims.claim(name));
};

describe("member path claims", () => {
  it.each([
    ["a repeated name", ["a/b.txt", "A/B.TXT"]],
    ["another spelling of one name", ["caf\u00e9", "cafe\u0301"]],
    ["a file inside a file", ["a", "A/b.txt"]],
    ["a file deep inside a file", ["a/b", "a/b/c/d.txt"]],
    ["a file named like a directory", ["a/b/c.txt", "A/B"]],
    ["an unsafe name", ["kept", "../up"]],
    ["an empty segment", ["kept", "a//b"]],
    ["a lone surrogate", ["kept", "a/\udcff.png"]],
    ["a segment over 255 UTF-8 bytes", ["kept", `a/${"\u00e9".repeat(128)}`]],
    [
      "a path over 2,048 bytes",
      ["kept", `${"a".repeat(250)}/`.repeat(8) + "b".repeat(41)],
    ],
  ])("refuses %s", (_name, names) => {
    expect(claimAll(names)).toEqual([names[0], undefined]);
  });

  it("keeps the longest names it allows", () => {
    const names = [
      `a/${"\u00e9".repeat(127)}b`,
      `${"a".repeat(250)}/`.repeat(8) + "b".repeat(40),
      "\u{1f600}.png",
    ];
    expect(claimAll(names)).toEqual(names);
  });

  it("keeps files that share directories", () => {
    const names = ["a/b/c.txt", "a/b/d.txt", "a/e.txt", "ab"];
    expect(claimAll(names)).toEqual(names);
  });

  it("keeps the first spelling of each directory", () => {
    expect(
      claimAll([
        "Images/a.png",
        "images/B.png",
        "IMAGES/Sub/c.png",
        "images/sub/Deep/d.png",
        "\u0130mg/e.png",
        "i\u0307mg/f.png",
      ]),
    ).toEqual([
      "Images/a.png",
      "Images/B.png",
      "Images/Sub/c.png",
      "Images/Sub/Deep/d.png",
      "\u0130mg/e.png",
      "\u0130mg/f.png",
    ]);
  });

  it("refuses names with too many segments", () => {
    const deepest = "a/".repeat(MEMBER_PATH_SEGMENTS - 1);
    expect(claimAll([`${deepest}b`, `${deepest}b/c`, `x/${deepest}b`])).toEqual(
      [`${deepest}b`, undefined, undefined],
    );
  });

  it("stops adding directories at its allowance", () => {
    expect(claimAll(["a/b/1", "c/2", "a/b/3", "4"], 2)).toEqual([
      "a/b/1",
      undefined,
      "a/b/3",
      "4",
    ]);
  });

  it.each(["unnamed/other.txt", "Unnamed", "unnamed"])(
    "avoids the stored name %s",
    (name) => {
      const claims = new MemberPathClaims();
      expect(claims.unusedDirectory()).toBe("unnamed");
      claims.claim(name);
      expect(claims.unusedDirectory()).toBe("unnamed-2");
    },
  );
});
