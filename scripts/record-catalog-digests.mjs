import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const compiledRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../dist",
);
const { createCatalogDigestProfiles, DEFAULT_CATALOG_IDENTITY } = await import(
  pathToFileURL(join(compiledRoot, "contracts/catalog/catalogIdentity.js")).href
);
const digestProfiles = createCatalogDigestProfiles();
const profiles = Object.entries(digestProfiles)
  .map(
    ([output, digests]) =>
      `${JSON.stringify(output)}: Object.freeze(${JSON.stringify(digests)})`,
  )
  .join(",");
const defaultCounts = JSON.stringify(DEFAULT_CATALOG_IDENTITY.counts);
const defaultDigests = JSON.stringify(digestProfiles.off);
await writeFile(
  join(compiledRoot, "contracts/catalog/recordedCatalogDigests.js"),
  `/** Recorded from compiled catalog profiles by scripts/record-catalog-digests.mjs; do not edit. */\nexport const RECORDED_CATALOG_DIGEST_PROFILES = Object.freeze({${profiles}});\nexport const RECORDED_DEFAULT_CATALOG_IDENTITY = Object.freeze({ counts: Object.freeze(${defaultCounts}), digests: Object.freeze(${defaultDigests}) });\n`,
  "utf8",
);
