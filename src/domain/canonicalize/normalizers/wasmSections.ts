import { createHash } from "node:crypto";

import { knownCoverage } from "../../coverageAccumulator.js";
import { readLeb128, ULEB32 } from "../../leb128.js";
import { isStrictUtf8, strictUtf8Decoder } from "../../strictUtf8.js";
import type {
  CanonicalizeFact,
  CanonicalizeReduction,
} from "../canonicalizeArtifact.js";
import {
  canonicalizeDigest,
  canonicalizeSample,
  type ArtifactNormalizer,
  type NormalizedArtifactFacts,
  type NormalizerBudget,
} from "../normalizer.js";

const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
const WASM_VERSION_1 = Buffer.from([0x01, 0x00, 0x00, 0x00]);
const MAX_SECTIONS = 1_000_000;
const MAX_CUSTOM_NAME_BYTES = 128;

const CORE_SECTION_NAMES: Readonly<Record<number, string>> = {
  1: "type",
  2: "import",
  3: "function",
  4: "table",
  5: "memory",
  6: "global",
  7: "export",
  8: "start",
  9: "element",
  10: "code",
  11: "data",
  12: "data-count",
  13: "tag",
};

const LINK_RELEVANT_CUSTOM = new Set([
  "linking",
  "dylink",
  "dylink.0",
  "target_features",
]);

interface CustomName {
  readonly name: string;
  readonly nameBytes: number;
  readonly truncated: boolean;
  readonly readable: boolean;
  readonly contentStart: number;
}

const decodeNamePrefix = (slice: Buffer, truncated: boolean): string | null => {
  if (!truncated) return isStrictUtf8(slice) ? slice.toString("utf8") : null;
  try {
    return strictUtf8Decoder("preserve").decode(slice, { stream: true });
  } catch {
    return null;
  }
};

const readCustomName = (
  bytes: Buffer,
  payloadStart: number,
  payloadEnd: number,
): CustomName | null => {
  const header = readLeb128(bytes, payloadStart, payloadEnd, ULEB32);
  if ("failure" in header) return null;
  const nameBytes = Number(header.value);
  const nameEnd = header.next + nameBytes;
  if (nameEnd > payloadEnd) return null;
  const truncated = nameBytes > MAX_CUSTOM_NAME_BYTES;
  const decodeEnd = Math.min(nameEnd, header.next + MAX_CUSTOM_NAME_BYTES);
  const decoded = decodeNamePrefix(
    bytes.subarray(header.next, decodeEnd),
    truncated,
  );
  return {
    name: decoded ?? "",
    nameBytes,
    truncated,
    readable: decoded !== null,
    contentStart: nameEnd,
  };
};

const isLinkRelevant = (parsed: CustomName): boolean =>
  parsed.name.startsWith("reloc.") ||
  (!parsed.truncated && LINK_RELEVANT_CUSTOM.has(parsed.name));

const recognizes = (bytes: Buffer): boolean =>
  bytes.length >= 8 &&
  bytes.subarray(0, 4).equals(WASM_MAGIC) &&
  bytes.subarray(4, 8).equals(WASM_VERSION_1);

const coreSectionFact = (
  id: number,
  payloadStart: number,
  size: number,
): CanonicalizeFact => ({
  collection: "wasm-section",
  name: CORE_SECTION_NAMES[id] ?? `section-${String(id)}`,
  classification: "behavior-relevant",
  bytes: size,
  location: { offset: payloadStart, bytes: size },
  sha256: null,
  sample: null,
  detail:
    CORE_SECTION_NAMES[id] === undefined
      ? "Unknown core section id; retained as behavior-relevant."
      : null,
});

const linkSectionFact = (
  parsed: CustomName,
  payloadStart: number,
  size: number,
  region: Buffer,
): CanonicalizeFact => ({
  collection: "wasm-custom-section",
  name: parsed.name,
  classification: "behavior-relevant",
  bytes: size,
  location: { offset: payloadStart, bytes: size },
  sha256: canonicalizeDigest(region),
  sample: null,
  detail: parsed.truncated
    ? `Link-relevant custom section retained; declared name is ${String(parsed.nameBytes)} bytes, truncated to ${String(MAX_CUSTOM_NAME_BYTES)}.`
    : "Link-relevant custom section retained.",
});

const paddingSectionFact = (
  bytes: Buffer,
  parsed: CustomName | null,
  payloadStart: number,
  payloadEnd: number,
  size: number,
  region: Buffer,
  budget: NormalizerBudget,
): CanonicalizeFact => ({
  collection: "wasm-custom-section",
  name: parsed?.name ?? null,
  classification: "non-semantic-padding",
  bytes: size,
  location: { offset: payloadStart, bytes: size },
  sha256: canonicalizeDigest(region),
  sample: canonicalizeSample(
    bytes.subarray(parsed?.contentStart ?? payloadStart, payloadEnd),
    budget.sampleUnits,
  ),
  detail:
    parsed === null
      ? "Custom section with an unreadable name; non-semantic to execution."
      : parsed.truncated
        ? `Custom section; non-semantic to WASM execution. Declared name is ${String(parsed.nameBytes)} bytes, truncated to ${String(MAX_CUSTOM_NAME_BYTES)}.`
        : "Custom section; non-semantic to WASM execution.",
});

const malformedSectionFact = (
  payloadStart: number,
  size: number,
  region: Buffer,
): CanonicalizeFact => ({
  collection: "wasm-custom-section",
  name: null,
  classification: "unverified",
  bytes: size,
  location: { offset: payloadStart, bytes: size },
  sha256: canonicalizeDigest(region),
  sample: null,
  detail:
    "Custom section with an unreadable name-length field; its content is unverified.",
});

const invalidNameSectionFact = (
  payloadStart: number,
  nameBytes: number,
  size: number,
  region: Buffer,
): CanonicalizeFact => ({
  collection: "wasm-custom-section",
  name: null,
  classification: "unverified",
  bytes: size,
  location: { offset: payloadStart, bytes: size },
  sha256: canonicalizeDigest(region),
  sample: null,
  detail: `Custom section name (${String(nameBytes)} declared bytes) is not valid UTF-8; its identity is unverified.`,
});

interface CustomGroup {
  retained: number;
  examined: number;
  overflow: number;
  overflowBytes: number;
  readonly digest: ReturnType<typeof createHash>;
}

const newGroup = (): CustomGroup => ({
  retained: 0,
  examined: 0,
  overflow: 0,
  overflowBytes: 0,
  digest: createHash("sha256"),
});

const collapseIntoGroup = (
  group: CustomGroup,
  size: number,
  region: Buffer,
): void => {
  group.overflow += 1;
  group.overflowBytes += size;
  group.digest.update(canonicalizeDigest(region));
};

const groupReduction = (
  collection: string,
  group: CustomGroup,
  basis: string,
): CanonicalizeReduction => ({
  collection,
  examined: group.examined,
  retained: group.retained,
  collapsed: group.overflow,
  collapsed_bytes: group.overflowBytes,
  group_sha256: group.overflow > 0 ? group.digest.digest("hex") : null,
  basis,
});

const canonicalize = (
  bytes: Buffer,
  budget: NormalizerBudget,
): NormalizedArtifactFacts => {
  const core: CanonicalizeFact[] = [];
  const collapsed: CanonicalizeFact[] = [];
  const limitations: string[] = [];
  const coreSections = newGroup();
  const malformed = newGroup();
  const invalidName = newGroup();
  const padding = newGroup();
  const link = newGroup();
  let sectionsExamined = 0;
  let truncated = false;

  if (!recognizes(bytes)) {
    return {
      detected_format: "wasm",
      normalizer: "wasm-sections",
      core,
      collapsed,
      reductions: [],
      coverage: {
        status: "partial",
        examined: 0,
        total: null,
        truncated: false,
      },
      limitations: [
        "Selected bytes are not a WASM v1 module (magic or version mismatch); structure unverified.",
      ],
    };
  }

  let offset = 8;
  while (offset < bytes.length) {
    if (sectionsExamined >= MAX_SECTIONS) {
      truncated = true;
      limitations.push(
        `Stopped after ${String(MAX_SECTIONS)} sections; the remaining bytes are unverified.`,
      );
      break;
    }
    const id = bytes[offset]!;
    const size = readLeb128(bytes, offset + 1, bytes.length, ULEB32);
    if ("failure" in size) {
      truncated = true;
      limitations.push(
        `Malformed section length at byte ${String(offset)}; the remaining bytes are unverified.`,
      );
      break;
    }
    const payloadStart = size.next;
    const sectionSize = Number(size.value);
    const payloadEnd = payloadStart + sectionSize;
    if (payloadEnd > bytes.length) {
      truncated = true;
      limitations.push(
        `Truncated section at byte ${String(offset)} declares ${String(sectionSize)} payload bytes beyond the artifact; unverified.`,
      );
      break;
    }
    sectionsExamined += 1;
    const region = bytes.subarray(payloadStart, payloadEnd);

    if (id !== 0) {
      coreSections.examined += 1;
      if (coreSections.retained < budget.maxFacts) {
        coreSections.retained += 1;
        core.push(coreSectionFact(id, payloadStart, sectionSize));
      } else collapseIntoGroup(coreSections, sectionSize, region);
      offset = payloadEnd;
      continue;
    }

    const parsed = readCustomName(bytes, payloadStart, payloadEnd);
    if (parsed === null) {
      malformed.examined += 1;
      if (malformed.retained < budget.maxFacts) {
        malformed.retained += 1;
        collapsed.push(malformedSectionFact(payloadStart, sectionSize, region));
      } else collapseIntoGroup(malformed, sectionSize, region);
      offset = payloadEnd;
      continue;
    }
    if (!parsed.readable) {
      invalidName.examined += 1;
      if (invalidName.retained < budget.maxFacts) {
        invalidName.retained += 1;
        collapsed.push(
          invalidNameSectionFact(
            payloadStart,
            parsed.nameBytes,
            sectionSize,
            region,
          ),
        );
      } else collapseIntoGroup(invalidName, sectionSize, region);
      offset = payloadEnd;
      continue;
    }
    if (isLinkRelevant(parsed)) {
      link.examined += 1;
      if (link.retained < budget.maxFacts) {
        link.retained += 1;
        core.push(linkSectionFact(parsed, payloadStart, sectionSize, region));
      } else collapseIntoGroup(link, sectionSize, region);
    } else {
      padding.examined += 1;
      if (padding.retained < budget.maxFacts) {
        padding.retained += 1;
        collapsed.push(
          paddingSectionFact(
            bytes,
            parsed,
            payloadStart,
            payloadEnd,
            sectionSize,
            region,
            budget,
          ),
        );
      } else collapseIntoGroup(padding, sectionSize, region);
    }
    offset = payloadEnd;
  }

  const reductions: CanonicalizeReduction[] = [];
  if (coreSections.overflow > 0) {
    reductions.push(
      groupReduction(
        "wasm-section",
        coreSections,
        "Core sections beyond the exemplar budget were counted with a group digest, not retained; a well-formed module carries at most one of each.",
      ),
    );
    limitations.push(
      `${String(coreSections.overflow)} further core sections were collapsed to counts; raise max_facts to retain more exemplars.`,
    );
  }
  if (padding.overflow > 0) {
    reductions.push(
      groupReduction(
        "wasm-custom-section",
        padding,
        "Custom sections beyond the exemplar budget were counted with a group digest, not retained; they are non-semantic to execution.",
      ),
    );
    limitations.push(
      `${String(padding.overflow)} further custom sections were collapsed to counts; raise max_facts to retain more exemplars.`,
    );
  }
  if (link.overflow > 0) {
    reductions.push(
      groupReduction(
        "wasm-link-section",
        link,
        "Link-relevant custom sections beyond the exemplar budget were counted with a group digest; raise max_facts to retain more.",
      ),
    );
    limitations.push(
      `${String(link.overflow)} further link-relevant custom sections were collapsed to counts; raise max_facts to retain more exemplars.`,
    );
  }

  if (malformed.examined > 0) {
    if (malformed.overflow > 0)
      reductions.push(
        groupReduction(
          "wasm-custom-section",
          malformed,
          "Malformed custom sections beyond the exemplar budget were counted with a group digest and left unverified; raise max_facts to retain more.",
        ),
      );
    limitations.push(
      `${String(malformed.examined)} custom sections had an unreadable name-length field and were left unverified.`,
    );
  }

  if (invalidName.examined > 0) {
    if (invalidName.overflow > 0)
      reductions.push(
        groupReduction(
          "wasm-custom-section",
          invalidName,
          "Custom sections with non-UTF-8 names beyond the exemplar budget were counted with a group digest and left unverified; raise max_facts to retain more.",
        ),
      );
    limitations.push(
      `${String(invalidName.examined)} custom sections had a name that is not valid UTF-8 and were left unverified.`,
    );
  }

  const omitted =
    coreSections.overflow > 0 ||
    padding.overflow > 0 ||
    link.overflow > 0 ||
    malformed.overflow > 0 ||
    invalidName.overflow > 0;
  return {
    detected_format: "wasm",
    normalizer: "wasm-sections",
    core,
    collapsed,
    reductions,
    coverage: {
      status: knownCoverage(
        !truncated &&
          !omitted &&
          malformed.examined === 0 &&
          invalidName.examined === 0,
        "sections omitted or unverified",
      ),
      examined: sectionsExamined,
      total: truncated ? null : sectionsExamined,
      truncated,
    },
    limitations,
  };
};

export const wasmSectionNormalizer: ArtifactNormalizer = {
  id: "wasm-sections",
  format: "wasm",
  recognizes,
  canonicalize,
};
