import { describe, expect, it } from "vitest";

import { CANONICALIZE_SAMPLE_UNITS } from "../domain/canonicalize/canonicalizeArtifact.js";
import type { NormalizerBudget } from "../domain/canonicalize/normalizer.js";
import { canonicalizeAsarBytes, looksLikeAsar } from "./asarCanonicalize.js";

const budget: NormalizerBudget = {
  maxFacts: 128,
  maxDepth: 32,
  sampleUnits: CANONICALIZE_SAMPLE_UNITS,
};

const asarArchiveRaw = (
  headerJson: Buffer,
  content: Buffer = Buffer.alloc(0),
): Buffer => {
  const headerBytes = headerJson.length + 8;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerBytes, 4);
  prefix.writeUInt32LE(headerBytes - 4, 8);
  prefix.writeUInt32LE(headerJson.length, 12);
  return Buffer.concat([prefix, headerJson, content]);
};

describe("canonicalizeAsarBytes header decoding", () => {
  it("rejects invalid UTF-8 in an otherwise valid header, by UTF-8 failure", async () => {
    const header = Buffer.concat([
      Buffer.from('{"files":{"a', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('b":{"size":1,"offset":"0"}}}', "utf8"),
    ]);
    const bytes = asarArchiveRaw(header);
    expect(looksLikeAsar(bytes)).toBe(true);
    await expect(canonicalizeAsarBytes(bytes, budget)).rejects.toThrow(
      /not valid UTF-8/iu,
    );
  });

  it("reports nonzero JSON alignment padding and unexamined header bytes", async () => {
    const json = Buffer.from('{"files":{} }', "utf8");
    const headerBytes = 28;
    const bytes = Buffer.alloc(8 + headerBytes);
    bytes.writeUInt32LE(4, 0);
    bytes.writeUInt32LE(headerBytes, 4);
    bytes.writeUInt32LE(headerBytes - 4, 8);
    bytes.writeUInt32LE(json.length, 12);
    json.copy(bytes, 16);
    bytes[30] = 0xff;
    bytes.fill(0xee, 32);
    expect(looksLikeAsar(bytes)).toBe(true);
    const facts = await canonicalizeAsarBytes(bytes, budget);
    expect(facts.limitations).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/alignment padding is at file offset 30\./u),
        expect.stringMatching(
          /^4 byte\(s\) in the ASAR header pickle, the first at offset 32,/u,
        ),
      ]),
    );
  });
});

describe("canonicalizeAsarBytes header admission", () => {
  it("refuses to parse a header beyond this pass's fixed header budget, not a configurable setting", async () => {
    const headerJson = Buffer.alloc(16 * 1024 * 1024 + 64, 0x20);
    headerJson[0] = 0x7b;
    const bytes = asarArchiveRaw(headerJson);
    expect(looksLikeAsar(bytes)).toBe(true);
    const facts = await canonicalizeAsarBytes(bytes, budget);
    expect(facts.core).toHaveLength(0);
    expect(facts.coverage.status).toBe("partial");
    expect(facts.coverage.truncated).toBe(true);
    expect(facts.limitations[0]).toMatch(/fixed .*header budget/iu);
    expect(facts.limitations[0]).toMatch(/unverified/iu);
    expect(facts.limitations.join(" ")).not.toMatch(/listing budget/iu);
  });
});

describe("canonicalizeAsarBytes reachable retention priority", () => {
  it("retains a reachable entrypoint listed after more than max_facts other files", async () => {
    const manifest = Buffer.from(JSON.stringify({ main: "main.js" }), "utf8");
    const files: Record<string, unknown> = {
      "package.json": { size: manifest.length, offset: "0" },
    };
    for (let index = 0; index < 6; index += 1)
      files[`filler${String(index)}.js`] = { size: 1, unpacked: true };
    files["main.js"] = { size: 2, unpacked: true };
    const header = Buffer.from(JSON.stringify({ files }), "utf8");
    const bytes = asarArchiveRaw(header, manifest);

    const facts = await canonicalizeAsarBytes(bytes, {
      ...budget,
      maxFacts: 3,
    });

    const mainFact = facts.core.find((fact) => fact.name === "main.js");
    expect(mainFact?.classification).toBe("behavior-relevant");
    expect(mainFact?.detail).toMatch(/reachable from package\.json/iu);
    expect(
      facts.core.find((fact) => fact.name === "package.json")?.classification,
    ).toBe("behavior-relevant");
    expect(
      facts.reductions.some(
        (reduction) => reduction.collection === "asar-entry",
      ),
    ).toBe(true);
  });

  it("gives a directory main's real index file priority over fillers", async () => {
    const manifest = Buffer.from(JSON.stringify({ main: "./lib" }), "utf8");
    const bytes = asarArchiveRaw(
      Buffer.from(
        JSON.stringify({
          files: {
            "package.json": { size: manifest.length, offset: "0" },
            "filler0.js": { size: 1, unpacked: true },
            "filler1.js": { size: 1, unpacked: true },
            lib: { files: { "index.js": { size: 2, unpacked: true } } },
          },
        }),
        "utf8",
      ),
      manifest,
    );

    const facts = await canonicalizeAsarBytes(bytes, {
      ...budget,
      maxFacts: 2,
    });

    const indexFact = facts.core.find((fact) => fact.name === "lib/index.js");
    expect(indexFact?.classification).toBe("behavior-relevant");
    expect(indexFact?.detail).toMatch(/reachable from package\.json/iu);
    expect(
      facts.core.some(
        (fact) =>
          fact.name === "lib" && fact.classification === "behavior-relevant",
      ),
    ).toBe(false);
    expect(
      facts.reductions.some(
        (reduction) => reduction.collection === "asar-entry",
      ),
    ).toBe(true);
  });
});

describe("canonicalizeAsarBytes source facts", () => {
  it("preserves an unpacked member's source facts through the returned facts", async () => {
    const manifest = Buffer.from(JSON.stringify({ main: "app.js" }), "utf8");
    const header = Buffer.from(
      JSON.stringify({
        files: {
          "package.json": { size: manifest.length, offset: "0" },
          "app.js": { size: 5, unpacked: true },
        },
      }),
      "utf8",
    );
    const bytes = asarArchiveRaw(header, manifest);
    const facts = await canonicalizeAsarBytes(bytes, budget);
    const appFact = facts.core.find((fact) => fact.name === "app.js");
    expect(appFact?.classification).toBe("behavior-relevant");
    expect(appFact?.detail).toMatch(/unpacked/iu);
    expect(appFact?.detail).toMatch(/outside this archive/iu);
  });

  it("does not trust packed bytes at an unpacked package.json's offset", async () => {
    const unrelated = Buffer.from(JSON.stringify({ main: "app.js" }), "utf8");
    const header = Buffer.from(
      JSON.stringify({
        files: {
          "package.json": {
            size: unrelated.length,
            offset: "0",
            unpacked: true,
          },
          "app.js": { size: unrelated.length, offset: "0" },
        },
      }),
      "utf8",
    );
    const facts = await canonicalizeAsarBytes(
      asarArchiveRaw(header, unrelated),
      budget,
    );
    expect(
      facts.core.find((fact) => fact.name === "app.js")?.classification,
    ).toBe("unverified");
    expect(facts.limitations.join(" ")).toMatch(/package\.json/u);
  });
});
