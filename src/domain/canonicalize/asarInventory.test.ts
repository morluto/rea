import { describe, expect, it } from "vitest";

import {
  classifyAsarInventory,
  reachableAsarPaths,
  resolveMainEntry,
  MAX_ASAR_MANIFEST_BYTES,
  MAX_REACHABLE_PATHS,
  type AsarInventoryEntry,
} from "./asarInventory.js";
import {
  CANONICALIZE_SAMPLE_UNITS,
  canonicalizeArtifactSchema,
} from "./canonicalizeArtifact.js";
import type { NormalizerBudget } from "./normalizer.js";

const budget = (
  overrides: Partial<NormalizerBudget> = {},
): NormalizerBudget => ({
  maxFacts: 128,
  maxDepth: 32,
  sampleUnits: CANONICALIZE_SAMPLE_UNITS,
  ...overrides,
});

const context = (
  overrides: Partial<Parameters<typeof classifyAsarInventory>[2]> = {},
) => ({
  reachable: new Set<string>(),
  inventoryTruncated: false,
  ...overrides,
});

const entry = (
  path: string,
  size: number | null,
  limitations: readonly string[] = [],
  source: Partial<
    Pick<AsarInventoryEntry, "unpacked" | "executable" | "declaredIntegrity">
  > = {},
): AsarInventoryEntry => ({
  path,
  kind: "file",
  size,
  unpacked: false,
  executable: false,
  declaredIntegrity: null,
  limitations,
  ...source,
});

const longPath = `${"a".repeat(600)}.js`;

describe("classifyAsarInventory", () => {
  it("marks a proven-reachable long path behavior-relevant, not a decoy", () => {
    const facts = classifyAsarInventory(
      [entry("index.js", 10), entry(longPath, 5)],
      budget(),
      context({ reachable: new Set(["index.js", longPath]) }),
    );
    expect(facts.detected_format).toBe("asar");
    expect(facts.normalizer).toBe("asar-listing");
    // The reachable long path stays behavior-relevant; its inflated name is
    // folded to a bounded form with the exact path retained by digest.
    const longFact = facts.core.find(
      (fact) =>
        fact.classification === "behavior-relevant" && fact.name !== "index.js",
    );
    expect(longFact).toBeDefined();
    expect((longFact?.name ?? "").length).toBeLessThanOrEqual(256);
    expect(longFact?.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(
      facts.collapsed.some(
        (fact) => fact.classification === "decoy-unreachable",
      ),
    ).toBe(false);
  });

  it("flags an unreferenced long path as decoy inflation", () => {
    const facts = classifyAsarInventory(
      [entry(longPath, 5)],
      budget(),
      context(),
    );
    expect(
      facts.collapsed.some(
        (fact) => fact.classification === "decoy-unreachable",
      ),
    ).toBe(true);
    expect(
      facts.reductions.some(
        (reduction) => reduction.collection === "asar-decoy",
      ),
    ).toBe(true);
  });

  it("counts entries beyond the exemplar budget with a group digest", () => {
    const entries = Array.from({ length: 10 }, (_unused, index) =>
      entry(`mod${String(index)}.js`, 1),
    );
    const facts = classifyAsarInventory(
      entries,
      budget({ maxFacts: 3 }),
      context(),
    );
    const reduction = facts.reductions.find(
      (candidate) => candidate.collection === "asar-entry",
    );
    expect(reduction).toMatchObject({
      examined: 10,
      retained: 3,
      collapsed: 7,
    });
    expect(reduction?.group_sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(facts.coverage.status).toBe("partial");
  });

  it("keeps an unknown declared size distinct from an empty file and surfaces its limitation", () => {
    const facts = classifyAsarInventory(
      [
        entry("weird.bin", null, [
          "ASAR entry declares a negative size, which is not a non-negative safe integer.",
        ]),
      ],
      budget(),
      context({ reachable: new Set(["weird.bin"]) }),
    );
    const fact = facts.core.find((candidate) => candidate.name === "weird.bin");
    expect(fact?.bytes).toBe(0);
    expect(fact?.detail).toMatch(/size is unknown/iu);
    expect(facts.limitations.join(" ")).toMatch(/negative size/iu);
  });

  it("bounds an oversized per-entry limitation and retains it by digest", () => {
    const huge = "x".repeat(2_000_000);
    const facts = classifyAsarInventory(
      [entry("a.js", 1, [huge])],
      budget(),
      context({ reachable: new Set(["a.js"]) }),
    );
    const joined = facts.limitations.join("");
    // The multi-megabyte note cannot reach the result unbounded.
    expect(joined.length).toBeLessThan(10_000);
    expect(joined).toMatch(/sha256 [a-f0-9]{64}/u);
  });

  it("reports a truncated listing with the reader's own guidance", () => {
    const facts = classifyAsarInventory([], budget(), {
      reachable: new Set(),
      inventoryTruncated: true,
      extraLimitations: [
        "ASAR expanded listing exceeds its budget; set asar.max_listing_bytes.",
      ],
    });
    expect(facts.coverage.status).toBe("partial");
    expect(facts.coverage.truncated).toBe(true);
    expect(facts.limitations[0]).toMatch(/asar\.max_listing_bytes/u);
    // The classifier does not add its own listing-budget note; the reason is the
    // caller's, so a header-budget caller is never misattributed to the listing.
    expect(facts.limitations).toHaveLength(1);
  });

  it("distinguishes a packed entry from an unpacked one of the same path and size", () => {
    const packed = classifyAsarInventory(
      [entry("app.js", 100)],
      budget(),
      context({ reachable: new Set(["app.js"]) }),
    );
    const unpacked = classifyAsarInventory(
      [entry("app.js", 100, [], { unpacked: true })],
      budget(),
      context({ reachable: new Set(["app.js"]) }),
    );
    const packedFact = packed.core.find((fact) => fact.name === "app.js");
    const unpackedFact = unpacked.core.find((fact) => fact.name === "app.js");
    // Same path and size, but the unpacked member's bytes live outside the
    // archive, so the facts must not be identical.
    expect(unpackedFact?.detail).not.toBe(packedFact?.detail);
    expect(unpackedFact?.detail).toMatch(/unpacked/iu);
    expect(unpackedFact?.detail).toMatch(/outside this archive/iu);
  });

  it("surfaces the executable bit and an unvalidated integrity declaration", () => {
    const facts = classifyAsarInventory(
      [
        entry("bin/tool", 200, [], {
          executable: true,
          declaredIntegrity: { algorithm: "sha256", digest: "a".repeat(64) },
        }),
      ],
      budget(),
      context({ reachable: new Set(["bin/tool"]) }),
    );
    const fact = facts.core.find((candidate) => candidate.name === "bin/tool");
    expect(fact?.detail).toMatch(/executable bit/iu);
    expect(fact?.detail).toMatch(/sha256 integrity digest/iu);
  });

  it("keeps an unknown executable permission distinct from a declared none", () => {
    // The owning reader reports null when it had no readable permission bits;
    // that unknown must stay visible rather than read as "not executable".
    const facts = classifyAsarInventory(
      [
        entry("bin/unknown", 10, [], { executable: null }),
        entry("bin/plain", 10, [], { executable: false }),
      ],
      budget(),
      context({ reachable: new Set(["bin/unknown", "bin/plain"]) }),
    );
    const detail = (name: string) =>
      facts.core.find((candidate) => candidate.name === name)?.detail;
    expect(detail("bin/unknown")).toMatch(/executable permission is unknown/iu);
    expect(detail("bin/plain")).not.toMatch(/executable/iu);
  });

  it("accepts a declared member size beyond 4 GiB in the fact schema", () => {
    const huge = classifyAsarInventory(
      [entry("model.bin", 5_000_000_000)],
      budget(),
      context({ reachable: new Set(["model.bin"]) }),
    );
    const parsed = canonicalizeArtifactSchema.parse({
      artifact: { path: "app.asar", sha256: "0".repeat(64), bytes: 1024 },
      requested_format: "asar",
      ...huge,
    });
    expect(parsed.core.find((fact) => fact.name === "model.bin")?.bytes).toBe(
      5_000_000_000,
    );
  });
});

describe("classifyAsarInventory aggregate byte limits", () => {
  it("saturates an over-limit collapsed byte total and keeps the result schema-valid", () => {
    // Two overflow members' declared sizes sum past safeCount's ceiling. Without
    // a cap collapsed_bytes exceeds the output schema and CanonicalizeService
    // returns AnalysisOutputError, discarding every retained fact. The aggregate
    // must saturate to the ceiling and disclose the over-limit state instead.
    const facts = classifyAsarInventory(
      [
        entry("a.js", 0),
        entry("b.js", Number.MAX_SAFE_INTEGER),
        entry("c.js", 1),
      ],
      budget({ maxFacts: 1 }),
      context({ reachable: new Set(["a.js", "b.js", "c.js"]) }),
    );
    const reduction = facts.reductions.find(
      (candidate) => candidate.collection === "asar-entry",
    );
    expect(reduction?.collapsed_bytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(facts.limitations.join(" ")).toMatch(/reportable maximum/u);
    expect(() =>
      canonicalizeArtifactSchema.parse({
        artifact: { path: "app.asar", sha256: "0".repeat(64), bytes: 1024 },
        requested_format: "asar",
        ...facts,
      }),
    ).not.toThrow();
  });

  it("saturates an over-limit decoy byte total and discloses it", () => {
    // Decoy aggregate sizes sum the same way; the decoy reduction must stay
    // schema-valid and report the saturated total as an explicit lower bound.
    const longA = `${"a".repeat(600)}.js`;
    const longB = `${"b".repeat(600)}.js`;
    const facts = classifyAsarInventory(
      [entry(longA, Number.MAX_SAFE_INTEGER), entry(longB, 1)],
      budget(),
      context(),
    );
    const reduction = facts.reductions.find(
      (candidate) => candidate.collection === "asar-decoy",
    );
    expect(reduction?.collapsed_bytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(facts.limitations.join(" ")).toMatch(/decoy inventory byte total/u);
  });
});

describe("classifyAsarInventory reachable retention priority", () => {
  it("retains a reachable entry listed after the budget is filled by others", () => {
    // Three non-reachable entries precede the reachable one under max_facts 2.
    // Sharing one budget in listing order would overflow the reachable entry;
    // reachable entries must claim the budget before unverified ones.
    const facts = classifyAsarInventory(
      [
        entry("a.js", 1),
        entry("b.js", 1),
        entry("c.js", 1),
        entry("main.js", 1),
      ],
      budget({ maxFacts: 2 }),
      context({ reachable: new Set(["main.js"]) }),
    );
    const mainFact = facts.core.find((fact) => fact.name === "main.js");
    expect(mainFact?.classification).toBe("behavior-relevant");
    expect(mainFact?.detail).toMatch(/reachable from package\.json/iu);
    // The non-reachable entries are what overflowed the fact budget, not main.js.
    expect(
      facts.reductions.some(
        (reduction) => reduction.collection === "asar-entry",
      ),
    ).toBe(true);
  });
});

describe("reachableAsarPaths", () => {
  it("resolves main and exports from a package.json member", () => {
    const { reachable, limitation } = reachableAsarPaths(
      Buffer.from(
        JSON.stringify({
          main: "./dist/app.js",
          exports: { ".": "./index.js" },
        }),
        "utf8",
      ),
    );
    expect(reachable.has("package.json")).toBe(true);
    expect(reachable.has("dist/app.js")).toBe(true);
    expect(reachable.has("index.js")).toBe(true);
    expect(limitation).toBeUndefined();
  });

  it("resolves entrypoints from nested conditional and array exports", () => {
    // Node's conditional and subpath exports nest objects and arrays; an
    // entrypoint named only in an import/require pair must still be reachable.
    // An array stops at its first usable path, so an entry after it is a decoy.
    const { reachable } = reachableAsarPaths(
      Buffer.from(
        JSON.stringify({
          exports: {
            ".": { import: "./index.mjs", require: "./index.cjs" },
            "./feature": [{ import: "./feature.mjs" }, "./feature.js"],
            "./fixed": ["./fixed.js", "./a-decoy.js"],
          },
        }),
        "utf8",
      ),
    );
    expect(reachable.has("index.mjs")).toBe(true);
    expect(reachable.has("index.cjs")).toBe(true);
    expect(reachable.has("feature.mjs")).toBe(true);
    expect(reachable.has("feature.js")).toBe(true);
    expect(reachable.has("fixed.js")).toBe(true);
    expect(reachable.has("a-decoy.js")).toBe(false);
  });

  it("keeps the branch Node falls through to after an empty default", () => {
    const { reachable } = reachableAsarPaths(
      Buffer.from(
        JSON.stringify({ exports: { default: {}, node: "./z-real.js" } }),
        "utf8",
      ),
    );
    expect(reachable.has("z-real.js")).toBe(true);
  });

  it("keeps an entrypoint behind a nested condition that starts with a dot", () => {
    const { reachable } = reachableAsarPaths(
      Buffer.from(
        JSON.stringify({
          exports: {
            ".": { ".debug": "./z-real.js", default: "./a-fallback.js" },
          },
        }),
        "utf8",
      ),
    );
    expect(reachable.has("z-real.js")).toBe(true);
    expect(reachable.has("a-fallback.js")).toBe(true);
  });

  it("discloses exports that Node refuses to read", () => {
    const { reachable, limitation } = reachableAsarPaths(
      Buffer.from(
        JSON.stringify({ exports: { ".": "./a.js", node: "./b.js" } }),
        "utf8",
      ),
    );
    expect([...reachable]).toEqual(["package.json"]);
    expect(limitation).toMatch(/Node refuses/u);
  });

  it("walks nested exports to the fixed depth and stops just beyond it", () => {
    // The exports walk descends to MAX_EXPORTS_DEPTH (8) container levels: a
    // leaf exactly at the limit stays reachable, while one container deeper is
    // left unverified so a crafted manifest cannot drive the walk without bound.
    const nest = (leaf: string, levels: number): unknown => {
      let value: unknown = leaf;
      for (let level = 0; level < levels; level += 1) value = { nested: value };
      return value;
    };
    const atLimit = reachableAsarPaths(
      Buffer.from(JSON.stringify({ exports: nest("./deep-ok.js", 8) }), "utf8"),
    );
    const pastLimit = reachableAsarPaths(
      Buffer.from(
        JSON.stringify({ exports: nest("./too-deep.js", 9) }),
        "utf8",
      ),
    );
    expect(atLimit.reachable.has("deep-ok.js")).toBe(true);
    // A leaf exactly at the limit is proven without a cutoff disclosure.
    expect(atLimit.limitation).toBeUndefined();
    expect(pastLimit.reachable.has("too-deep.js")).toBe(false);
    // The over-depth leaf leaves reachability unproven, never confabulated, and
    // the stopped walk is disclosed rather than reported as complete coverage.
    expect(pastLimit.reachable.has("package.json")).toBe(true);
    expect(pastLimit.limitation).toMatch(/nest beyond/u);
  });

  it("counts only the branch Node selects, not a decoy after default", () => {
    // Node resolves a conditions object to the first matching condition in
    // order, and `default` always matches — so `z-real.js` is loaded and the
    // later `node` branch is dead. Counting the decoy reachable would let it
    // (sorting earlier in the inventory) consume the fact budget ahead of the
    // real startup file.
    const { reachable } = reachableAsarPaths(
      Buffer.from(
        JSON.stringify({
          exports: { default: "./z-real.js", node: "./a-decoy.js" },
        }),
        "utf8",
      ),
    );
    expect(reachable.has("z-real.js")).toBe(true);
    expect(reachable.has("a-decoy.js")).toBe(false);
  });

  it("walks every branch before the first default condition", () => {
    // Conditions ahead of `default` may each be the one Node selects, so each
    // stays reachable; only branches after `default` are unreachable.
    const { reachable } = reachableAsarPaths(
      Buffer.from(
        JSON.stringify({
          exports: {
            import: "./esm.js",
            require: "./cjs.js",
            default: "./fallback.js",
            node: "./dead.js",
          },
        }),
        "utf8",
      ),
    );
    expect(reachable.has("esm.js")).toBe(true);
    expect(reachable.has("cjs.js")).toBe(true);
    expect(reachable.has("fallback.js")).toBe(true);
    expect(reachable.has("dead.js")).toBe(false);
  });

  it("leaves a wildcard subpath pattern unresolved and discloses it", () => {
    // A `*` target resolves only against a concrete request; adding it literally
    // would record a `*` path that names no member, so it is reported unverified.
    const { reachable, limitation } = reachableAsarPaths(
      Buffer.from(
        JSON.stringify({ exports: { "./*": "./dist/*.js" } }),
        "utf8",
      ),
    );
    expect(reachable.has("dist/*.js")).toBe(false);
    expect([...reachable]).toEqual(["package.json"]);
    expect(limitation).toMatch(/wildcard/u);
  });

  it("leaves reachability unproven on a malformed manifest and discloses the gap", () => {
    const { reachable, limitation } = reachableAsarPaths(
      Buffer.from("{ not json", "utf8"),
    );
    expect(reachable.has("package.json")).toBe(true);
    expect(reachable.size).toBe(1);
    expect(limitation).toMatch(/not valid JSON/u);
  });

  it("decodes a BOM-prefixed package.json so its startup facts survive", () => {
    // Node loads a package.json that carries a leading UTF-8 BOM; decoding must
    // drop the signature rather than let it throw and silently erase every
    // declared entrypoint, which would let fillers outrank the real startup file.
    const { reachable, limitation } = reachableAsarPaths(
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(
          JSON.stringify({ main: "./dist/app.js", exports: "./index.js" }),
          "utf8",
        ),
      ]),
    );
    expect(reachable.has("dist/app.js")).toBe(true);
    expect(reachable.has("index.js")).toBe(true);
    expect(limitation).toBeUndefined();
  });

  it("discloses a gap when the manifest is not decodable UTF-8", () => {
    // A lone continuation byte is invalid UTF-8; fail closed with a disclosed
    // limitation instead of masking it with U+FFFD and parsing garbage.
    const { reachable, limitation } = reachableAsarPaths(
      Buffer.from([0x7b, 0x80, 0x7d]),
    );
    expect(reachable.has("package.json")).toBe(true);
    expect(reachable.size).toBe(1);
    expect(limitation).toMatch(/not decodable UTF-8/u);
  });

  it("does not parse a manifest beyond the fixed budget and reports it", () => {
    // A small header can declare a package.json holding most of the archive's
    // bytes; the pass must not decode and parse it whole.
    const oversized = Buffer.alloc(MAX_ASAR_MANIFEST_BYTES + 1, 0x20);
    const { reachable, limitation } = reachableAsarPaths(oversized);
    expect(reachable.has("package.json")).toBe(true);
    expect(reachable.size).toBe(1);
    expect(limitation).toMatch(/manifest budget/u);
  });

  it("caps retained reachable paths and reports partial reachability", () => {
    const exports: Record<string, string> = {};
    for (let index = 0; index <= MAX_REACHABLE_PATHS + 10; index += 1)
      exports[`./k${String(index)}`] = `./mod${String(index)}.js`;
    const { reachable, limitation } = reachableAsarPaths(
      Buffer.from(JSON.stringify({ exports }), "utf8"),
    );
    expect(reachable.size).toBeLessThanOrEqual(MAX_REACHABLE_PATHS);
    expect(limitation).toMatch(/reachability is partial/u);
  });

  it("resolves a directory main to its index file against the inventory", () => {
    // Node loads `lib/index.js` for a `main` of "./lib"; the bare directory must
    // not take reachable priority over the real startup file.
    const { reachable } = reachableAsarPaths(
      Buffer.from(JSON.stringify({ main: "./lib" }), "utf8"),
      new Set(["lib/index.js", "lib/helper.js"]),
    );
    expect(reachable.has("lib/index.js")).toBe(true);
    expect(reachable.has("lib")).toBe(false);
  });

  it("resolves an extensionless main to its file against the inventory", () => {
    const { reachable } = reachableAsarPaths(
      Buffer.from(JSON.stringify({ main: "./app" }), "utf8"),
      new Set(["app.js"]),
    );
    expect(reachable.has("app.js")).toBe(true);
    expect(reachable.has("app")).toBe(false);
  });

  it("keeps the literal main when the inventory resolves nothing", () => {
    // An unresolvable main still records a best-effort literal rather than a
    // false negative; it simply matches no real entry.
    const { reachable } = reachableAsarPaths(
      Buffer.from(JSON.stringify({ main: "./lib" }), "utf8"),
      new Set(["unrelated.js"]),
    );
    expect(reachable.has("lib")).toBe(true);
  });

  it("does not apply main's fallback to exact exports targets", () => {
    // `exports` targets are fully specified; even with an inventory, an exports
    // string is added verbatim, never index- or extension-resolved.
    const { reachable } = reachableAsarPaths(
      Buffer.from(JSON.stringify({ exports: { ".": "./feature" } }), "utf8"),
      new Set(["feature/index.js"]),
    );
    expect(reachable.has("feature")).toBe(true);
    expect(reachable.has("feature/index.js")).toBe(false);
  });
});

describe("resolveMainEntry", () => {
  it("prefers an exact file over extension and index fallbacks", () => {
    const files = new Set(["lib", "lib.js", "lib/index.js"]);
    expect(resolveMainEntry("./lib", files)).toBe("lib");
  });

  it("tries sibling extensions before a directory index", () => {
    expect(resolveMainEntry("./app", new Set(["app.js", "app/index.js"]))).toBe(
      "app.js",
    );
    expect(resolveMainEntry("./app", new Set(["app/index.js"]))).toBe(
      "app/index.js",
    );
  });

  it("strips a trailing slash so a directory main resolves to its index", () => {
    expect(resolveMainEntry("./lib/", new Set(["lib/index.json"]))).toBe(
      "lib/index.json",
    );
  });

  it("returns the normalized literal when no inventory is supplied", () => {
    expect(resolveMainEntry("./dist/app.js", new Set())).toBe("dist/app.js");
  });
});
