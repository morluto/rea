import { u32 } from "../../../tests/fixtures/apkSignature/integers.js";
import { describe, expect, it } from "vitest";
import { apkSchemeValue } from "../../../tests/fixtures/apkSignature/signingScheme.js";

import {
  contentDigestAlgorithm,
  decodeRotationLineage,
  decodeSigners,
} from "./apkSignatureSchemes.js";

const MAX_SIGNERS = 32;
const MAX_LINEAGE_NODES = 32;

const ATTR_ID = 0xbeeff00d;

const lp = (bytes: readonly number[]): number[] => [
  ...u32(bytes.length),
  ...bytes,
];
const seq = (elements: readonly (readonly number[])[]): number[] =>
  lp(elements.flatMap((e) => lp(e)));

const CERT_DER = [0x30, 0x03, 0x01, 0x02, 0x03];
const DIGEST = [0xde, 0xad, 0xbe, 0xef];
const digestElement = [...u32(0x0103), ...lp(DIGEST)];
const attrElement = [...u32(ATTR_ID), 0x01];

const schemeValue = (
  signedData: readonly number[],
  sdkRange?: { min: number; max: number },
): Uint8Array => apkSchemeValue(Uint8Array.from(signedData), sdkRange);

it.each(["missing signature records", "truncated public key"])(
  "rejects a signer with %s",
  (kind) => {
    const signed = [...seq([digestElement]), ...seq([CERT_DER]), ...seq([])];
    const signatures = seq([[...u32(0x0103), ...lp([1, 2])]]);
    const signer =
      kind === "missing signature records"
        ? lp(signed)
        : [...lp(signed), ...signatures, ...u32(5), 1];
    expect(decodeSigners(Uint8Array.from(seq([signer])), "v2")).toMatchObject({
      ok: false,
      error: { kind: "malformed-signer" },
    });
  },
);

it("preserves unparsed suffixes instead of refusing reader-compatible extensions", () => {
  const signed = [
    ...seq([[...digestElement, 0xaa]]),
    ...seq([CERT_DER]),
    ...seq([]),
    ...lp([]),
  ];
  const signer = [
    ...lp(signed),
    ...seq([[...u32(0x0103), ...lp([1]), 0xbb]]),
    ...lp([1]),
    0xcc,
  ];
  const result = decodeSigners(Uint8Array.from([...seq([signer]), 0xdd]), "v2");
  if (!result.ok) throw result.error;
  expect(result.value.uninterpretedBytes).toBe(1);
  expect(result.value.signers[0]).toMatchObject({
    uninterpretedSignedDataBytes: 4,
    uninterpretedSignerBytes: 1,
  });
  expect(result.value.signers[0]!.digests[0]!.uninterpretedBytes).toBe(1);
  expect(result.value.signers[0]!.signatures[0]!.uninterpretedBytes).toBe(1);
});

const withSdkRange = (min: number, max: number, outer = { min, max }) =>
  schemeValue(
    [
      ...seq([digestElement]),
      ...seq([CERT_DER]),
      ...u32(min),
      ...u32(max),
      ...seq([attrElement]),
    ],
    outer,
  );

describe.each(["v3", "v3.1"] as const)("%s signer SDK range", (version) => {
  it("rejects an outer range that disagrees with the signed fields", () => {
    const value = withSdkRange(28, 34, { min: 29, max: 34 });
    expect(decodeSigners(value, version)).toMatchObject({
      ok: false,
      error: {
        kind: "malformed-signer",
        detail: expect.stringContaining("disagrees"),
      },
    });
  });
  it("rejects matching ranges whose maximum precedes the minimum", () => {
    expect(decodeSigners(withSdkRange(35, 34), version)).toMatchObject({
      ok: false,
      error: {
        kind: "malformed-signer",
        detail: expect.stringContaining("SDK range"),
      },
    });
  });
  it.each([
    [21, 34],
    [34, 34],
    [34, 0xffffffff],
  ])("keeps inclusive unsigned bounds %i through %i", (minSdk, maxSdk) => {
    expect(decodeSigners(withSdkRange(minSdk, maxSdk), version)).toMatchObject({
      ok: true,
      value: { signers: [{ minSdk, maxSdk, attributes: [{ id: ATTR_ID }] }] },
    });
  });
});

it("preserves an unknown unsigned algorithm ID", () => {
  const signed = [
    ...seq([[...u32(0xfedcba98), ...lp(DIGEST)]]),
    ...seq([CERT_DER]),
    ...seq([]),
  ];
  const result = decodeSigners(schemeValue(signed), "v2");
  if (!result.ok) throw result.error;
  expect(result.value.signers[0]!.digests[0]!.algorithmId).toBe(0xfedcba98);
  expect(contentDigestAlgorithm(0xfedcba98)).toBeNull();
});

describe("APK scheme signer decoder", () => {
  it.each(
    [
      [...lp(lp([1])), ...u32(0), ...u32(0x0103), ...lp([1])],
      [...lp([...lp([1]), ...u32(0x0103)]), ...u32(0)],
      [...lp([...lp([1]), ...u32(0x0103)]), ...u32(0), ...u32(0x0103)],
      [
        ...lp([...lp([1]), ...u32(0x0103)]),
        ...u32(0),
        ...u32(0x0103),
        ...u32(2),
        1,
      ],
    ].map((node) => ({ node })),
  )(
    "refuses lineage nodes missing required algorithm/signature framing",
    ({ node }) => {
      expect(
        decodeRotationLineage(Uint8Array.from([...u32(1), ...lp(node)]), "v3"),
      ).toMatchObject({ ok: false, error: { kind: "malformed-signer" } });
    },
  );
  it("decodes a v2 signer's digests, certificate and attributes", () => {
    const signedData = [
      ...seq([digestElement]),
      ...seq([CERT_DER]),
      ...seq([attrElement]),
    ];
    const result = decodeSigners(schemeValue(signedData), "v2");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.signers).toHaveLength(1);
    const signer = result.value.signers[0]!;
    expect(
      signer.digests.map(({ algorithmId, digest }) => ({
        algorithmId,
        digest: [...digest],
      })),
    ).toEqual([{ algorithmId: 0x0103, digest: DIGEST }]);
    expect(
      signer.signatures.map(({ algorithmId, signature }) => ({
        algorithmId,
        bytes: [...signature],
      })),
    ).toEqual([{ algorithmId: 0x0103, bytes: [1] }]);
    expect([...signer.certificates[0]!]).toEqual(CERT_DER);
    expect(signer.minSdk).toBeNull();
    expect(signer.attributes[0]!.id).toBe(ATTR_ID);
  });

  it("refuses a truncated signer sequence", () => {
    const result = decodeSigners(Uint8Array.from(u32(9999)), "v2");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("malformed-signer");
  });

  it("names the failing signer", () => {
    const truncated = decodeSigners(
      Uint8Array.from(seq([lp([...seq([digestElement]), ...u32(99)])])),
      "v3",
    );
    expect(truncated.ok).toBe(false);
    if (!truncated.ok)
      expect(truncated.error).toMatchObject({
        kind: "malformed-signer",
        detail: expect.stringContaining("signer 0") as string,
      });
  });

  it("maps signature-algorithm ids to content-digest algorithms", () => {
    expect(contentDigestAlgorithm(0x0103)).toBe("sha256");
    expect(contentDigestAlgorithm(0x0104)).toBe("sha512");
    expect(contentDigestAlgorithm(0x0421)).toBe("verity-sha256");
    expect(contentDigestAlgorithm(0x0425)).toBe("verity-sha256");
    expect(contentDigestAlgorithm(0x9999)).toBeNull();
  });
});

it("distinguishes an extra framed signer from an incomplete frame at capacity", () => {
  const signer = schemeValue([
    ...seq([digestElement]),
    ...seq([CERT_DER]),
    ...seq([]),
  ]).subarray(4);
  const prefix = Array.from({ length: MAX_SIGNERS }, () => [...signer]).flat();
  expect(decodeSigners(Uint8Array.from(lp(prefix)), "v2").ok).toBe(true);
  expect(
    decodeSigners(Uint8Array.from(lp([...prefix, ...signer])), "v2"),
  ).toMatchObject({
    ok: false,
    error: {
      kind: "limit",
      failure: { limit: { name: "signers", maximum: MAX_SIGNERS } },
    },
  });
  expect(
    decodeSigners(Uint8Array.from(lp([...prefix, ...signer])), "v2", {
      maxSigners: MAX_SIGNERS + 1,
    }).ok,
  ).toBe(true);
  const manyDigests = schemeValue([
    ...seq(Array.from({ length: 2 }, () => digestElement)),
    ...seq([CERT_DER]),
    ...seq([]),
  ]);
  expect(decodeSigners(manyDigests, "v2", { maxElements: 1 })).toMatchObject({
    ok: false,
    error: {
      kind: "limit",
      failure: { limit: { name: "digests", maximum: 1 } },
    },
  });
  expect(decodeSigners(manyDigests, "v2", { maxElements: 2 }).ok).toBe(true);
  for (const incomplete of [[1], [...u32(3), 1]]) {
    expect(
      decodeSigners(Uint8Array.from(lp([...prefix, ...incomplete])), "v2"),
    ).toMatchObject({
      ok: false,
      error: { kind: "malformed-signer", detail: "signers element truncated" },
    });
  }
});

describe("APK proof-of-rotation lineage", () => {
  it("decodes lineage nodes with each node's own retained flags", () => {
    const node = (cert: number[], flags: number): number[] =>
      lp([
        ...lp([...lp(cert), ...u32(0x0103)]),
        ...u32(flags),
        ...u32(0x0103),
        ...lp([1]),
      ]);
    const lineage = decodeRotationLineage(
      Uint8Array.from([...u32(1), ...node([1, 2], 22), ...node([3, 4], 21)]),
      "v3",
    );
    expect(lineage.ok).toBe(true);
    if (!lineage.ok) return;
    expect(lineage.value.map((n) => [[...n.certificate], n.flags])).toEqual([
      [[1, 2], 22],
      [[3, 4], 21],
    ]);
  });

  it("distinguishes incomplete lineage frames from an extra framed node at capacity", () => {
    const badVersion = decodeRotationLineage(Uint8Array.from(u32(2)), "v3");
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.kind).toBe("malformed-signer");
    const node = lp([
      ...lp([...lp([1]), ...u32(0x0103)]),
      ...u32(0),
      ...u32(0x0103),
      ...lp([]),
    ]);
    const prefix = [
      ...u32(1),
      ...Array.from({ length: MAX_LINEAGE_NODES }, () => node).flat(),
    ];
    expect(decodeRotationLineage(Uint8Array.from(prefix), "v3.1").ok).toBe(
      true,
    );
    const tooLong = decodeRotationLineage(
      Uint8Array.from([...prefix, ...node]),
      "v3.1",
    );
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok)
      expect(tooLong.error).toMatchObject({
        kind: "limit",
        failure: {
          limit: { name: "lineage-nodes", maximum: MAX_LINEAGE_NODES },
        },
      });
    expect(
      decodeRotationLineage(
        Uint8Array.from([...prefix, ...node]),
        "v3.1",
        MAX_LINEAGE_NODES + 1,
      ).ok,
    ).toBe(true);
    for (const incomplete of [[1], [...u32(3), 1]]) {
      expect(
        decodeRotationLineage(
          Uint8Array.from([...prefix, ...incomplete]),
          "v3.1",
        ),
      ).toMatchObject({
        ok: false,
        error: { kind: "malformed-signer", detail: "lineage node truncated" },
      });
    }
  });
});

it.each([0x20, 0x100, 0x80000000])(
  "rejects undefined capability flag bits 0x%s in a lineage node",
  (flags) => {
    const node = lp([
      ...lp([...lp([1, 2]), ...u32(0x0103)]),
      ...u32(flags),
      ...u32(0x0103),
      ...lp([1]),
    ]);
    expect(
      decodeRotationLineage(Uint8Array.from([...u32(1), ...node]), "v3"),
    ).toMatchObject({
      ok: false,
      error: {
        kind: "malformed-signer",
        detail: "lineage node flags contain undefined capability bits",
      },
    });
  },
);
