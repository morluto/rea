import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  indefinite,
  oid,
  withIssuer,
  withRepeatedExtensions,
  withSerial,
  withSubjectKeyIdentifiers,
  LEAF_CERTIFICATE,
  LEAF_KEY_IDENTIFIER,
  LEAF_SHA256,
  OID_ECDSA_SHA256,
  OID_SHA256,
  OPENSSL_BLOCK_ISSUER_SERIAL,
  OPENSSL_BLOCK_KEY_ID,
  ROOT_CERTIFICATE,
  ROOT_SHA256,
  signedDataBlock,
  signerInfo,
  tlv,
} from "../../../tests/fixtures/apkSignature/v1SignatureBlock.js";
import { decodeV1SignatureBlock } from "./apkV1SignatureBlock.js";

const MAX_V1_BLOCK_CERTIFICATES = 32;
const MAX_V1_SIGNER_INFOS = 32;
const MAX_ASN1_ELEMENTS = 65_536;

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const decoded = (bytes: Uint8Array) => {
  const result = decodeV1SignatureBlock(bytes);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};

const errorOf = (bytes: Uint8Array) => {
  const result = decodeV1SignatureBlock(bytes);
  if (result.ok) throw new Error("expected a decode error");
  return result.error;
};

it.each([
  new Uint8Array(),
  tlv(0x02, Uint8Array.of(1)),
  Uint8Array.of(0x04, 0x02, 1),
])(
  "refuses an absent, mistagged or truncated SignerInfo signature",
  (signature) => {
    expect(
      decodeV1SignatureBlock(
        signedDataBlock({
          certificates: [LEAF_CERTIFICATE],
          signerInfos: [signerInfo({ names: LEAF_CERTIFICATE, signature })],
        }),
      ),
    ).toMatchObject({ ok: false, error: { kind: "malformed-pkcs7" } });
  },
);

describe("CMS version fields", () => {
  const issuer = signerInfo({ names: LEAF_CERTIFICATE });
  const blockWithVersion = (versionBytes: Uint8Array) =>
    signedDataBlock({
      versionBytes,
      certificates: [LEAF_CERTIFICATE],
      signerInfos: [issuer],
    });

  it.each([1, 3, 4, 5])(
    "recognizes SignedData version %i at the version field",
    (version) => {
      expect(
        decoded(blockWithVersion(Uint8Array.of(version))).signerInfos,
      ).toMatchObject([
        { identifiedBy: "issuer-and-serial", certificateIndex: 0 },
      ]);
    },
  );

  it.each([0, 2, 6])("rejects unsupported SignedData version %i", (version) => {
    expect(errorOf(blockWithVersion(Uint8Array.of(version)))).toEqual({
      kind: "malformed-pkcs7",
      detail: `SignedData version ${String(version)} is outside the supported set`,
    });
  });

  it("rejects a digestAlgorithms member that is not an AlgorithmIdentifier", () => {
    const block = Buffer.from(
      signedDataBlock({
        certificates: [LEAF_CERTIFICATE],
        signerInfos: [issuer],
      }),
    );
    const digestAlgorithms = block.indexOf(
      Buffer.from([0x31, 0x0d, 0x30, 0x0b, 0x06, 0x09]),
    );
    expect(digestAlgorithms).toBeGreaterThanOrEqual(0);
    block[digestAlgorithms + 2] = 0x02;
    expect(errorOf(block)).toEqual({
      kind: "malformed-pkcs7",
      detail: "digestAlgorithm 0 has tag 0x2, expected 0x30",
    });
  });

  it.each(
    [[], [0xff], [0, 1], [1, 0], [3, 0]].map((bytes) => ({
      bytes: Uint8Array.from(bytes),
    })),
  )("rejects invalid version bytes $bytes in either field", ({ bytes }) => {
    const second = signerInfo({ names: LEAF_CERTIFICATE, versionBytes: bytes });
    const mixed = signedDataBlock({
      certificates: [LEAF_CERTIFICATE],
      signerInfos: [issuer, second],
    });
    expect(errorOf(blockWithVersion(bytes))).toEqual({
      kind: "malformed-pkcs7",
      detail: "SignedData version is not a nonnegative single-octet integer",
    });
    expect(errorOf(mixed)).toEqual({
      kind: "malformed-pkcs7",
      detail: "signerInfo 1 version is not a nonnegative single-octet integer",
    });
  });

  it.each([0, 2, 3, 4])("rejects issuer-and-serial version %i", (version) => {
    const info = signerInfo({
      names: LEAF_CERTIFICATE,
      versionBytes: Uint8Array.of(version),
    });
    expect(
      errorOf(
        signedDataBlock({
          certificates: [LEAF_CERTIFICATE],
          signerInfos: [info],
        }),
      ),
    ).toEqual({
      kind: "malformed-pkcs7",
      detail: `signerInfo 0 version ${String(version)} does not match its issuer-and-serial identifier`,
    });
  });

  it.each(
    [
      tlv(0x80, LEAF_KEY_IDENTIFIER),
      tlv(0xa0, tlv(0x04, LEAF_KEY_IDENTIFIER)),
    ].map((identifier) => ({ identifier })),
  )(
    "requires version 3 for a subject-key identifier $identifier",
    ({ identifier }) => {
      const keyBlock = (version: number) =>
        signedDataBlock({
          versionBytes: Uint8Array.of(3),
          certificates: [LEAF_CERTIFICATE],
          signerInfos: [
            signerInfo({
              names: LEAF_CERTIFICATE,
              identifier,
              versionBytes: Uint8Array.of(version),
            }),
          ],
        });
      expect(decoded(keyBlock(3)).signerInfos).toMatchObject([
        { identifiedBy: "subject-key-identifier", certificateIndex: 0 },
      ]);
      expect(errorOf(keyBlock(1))).toEqual({
        kind: "malformed-pkcs7",
        detail:
          "signerInfo 0 version 1 does not match its subject-key identifier",
      });
    },
  );
});

describe("v1 signature block (PKCS#7 SignedData)", () => {
  it("names the leaf an OpenSSL SignerInfo identifies by issuer and serial", () => {
    const block = decoded(OPENSSL_BLOCK_ISSUER_SERIAL);
    expect(block.certificates.map(sha256)).toEqual([LEAF_SHA256, ROOT_SHA256]);
    expect(block.signerInfos).toEqual([
      {
        identifiedBy: "issuer-and-serial",
        certificateIndex: 0,
        digestAlgorithmOid: OID_SHA256,
        signatureAlgorithmOid: OID_ECDSA_SHA256,
      },
    ]);
  });

  it("names the leaf a SignerInfo identifies by subjectKeyIdentifier", () => {
    const block = decoded(OPENSSL_BLOCK_KEY_ID);
    expect(block.signerInfos).toEqual([
      {
        identifiedBy: "subject-key-identifier",
        certificateIndex: 0,
        digestAlgorithmOid: OID_SHA256,
        signatureAlgorithmOid: OID_ECDSA_SHA256,
      },
    ]);
  });

  it("identifies the leaf by its identifier, not by its position", () => {
    const block = decoded(
      signedDataBlock({
        certificates: [ROOT_CERTIFICATE, LEAF_CERTIFICATE],
        signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
      }),
    );
    expect(block.signerInfos[0]?.certificateIndex).toBe(1);
  });

  it("keeps a SignerInfo whose certificate the block lacks as unidentified", () => {
    const block = decoded(
      signedDataBlock({
        certificates: [ROOT_CERTIFICATE],
        signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
      }),
    );
    expect(block.signerInfos[0]?.certificateIndex).toBeNull();
    expect(block.certificates.map(sha256)).toEqual([ROOT_SHA256]);
  });

  it("names no certificate whose tbsCertificate repeats its extensions", () => {
    // RFC 5280 §4.1 allows one extensions [3]; a repeat is not a
    // TBSCertificate, so neither copy is chosen to name the signer.
    const repeated = withRepeatedExtensions(LEAF_CERTIFICATE);
    const block = decoded(
      signedDataBlock({
        certificates: [repeated],
        signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
      }),
    );
    expect(block.signerInfos[0]?.certificateIndex).toBeNull();
    expect(block.certificates.map(sha256)).toEqual([sha256(repeated)]);
  });

  it("accepts BER indefinite lengths on constructed elements", () => {
    const inner = signedDataBlock({
      certificates: [LEAF_CERTIFICATE],
      signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
    });
    const definite = decoded(inner);
    const header = inner[1]! > 0x80 ? 2 + (inner[1]! & 0x7f) : 2;
    const ber = indefinite(0x30, inner.subarray(header));
    const block = decoded(ber);
    expect(block.signerInfos).toEqual(definite.signerInfos);
    expect(block.certificates.map(sha256)).toEqual([LEAF_SHA256]);
  });

  it("reads the ContentInfo and counts trailing bytes, as apksig ignores them", () => {
    expect(decoded(OPENSSL_BLOCK_ISSUER_SERIAL).trailingBytes).toBe(0);
    const block = decoded(
      Uint8Array.from([...OPENSSL_BLOCK_ISSUER_SERIAL, 0, 0xff, 7]),
    );
    expect(block.trailingBytes).toBe(3);
    expect(block.signerInfos[0]?.certificateIndex).toBe(0);
    expect(block.certificates.map(sha256)).toEqual([LEAF_SHA256, ROOT_SHA256]);
  });

  it("reports malformed structure instead of an empty signer", () => {
    expect(errorOf(OPENSSL_BLOCK_ISSUER_SERIAL.subarray(0, 200)).kind).toBe(
      "malformed-pkcs7",
    );
    expect(errorOf(Uint8Array.from([0x78])).kind).toBe("malformed-pkcs7");
    expect(
      errorOf(
        signedDataBlock({
          certificates: [LEAF_CERTIFICATE],
          signerInfos: [],
          contentType: "1.2.840.113549.1.7.1",
        }),
      ),
    ).toEqual({
      kind: "malformed-pkcs7",
      detail: "contentType 1.2.840.113549.1.7.1 is not SignedData",
    });
    expect(
      errorOf(
        signedDataBlock({
          certificates: [tlv(0xa1, Uint8Array.from([0x05, 0x00]))],
          signerInfos: [],
        }),
      ).kind,
    ).toBe("malformed-pkcs7");
    expect(errorOf(Uint8Array.from([0x30, 0x80, 0x05, 0x00])).kind).toBe(
      "malformed-pkcs7",
    );
  });

  it("refuses certificate sets, SignerInfos and element counts past their bounds", () => {
    const many = Array.from(
      { length: MAX_V1_BLOCK_CERTIFICATES + 1 },
      () => LEAF_CERTIFICATE,
    );
    expect(
      errorOf(signedDataBlock({ certificates: many, signerInfos: [] })),
    ).toEqual({
      kind: "budget-exceeded",
      resource: "v1-block-certificates",
      limit: MAX_V1_BLOCK_CERTIFICATES,
    });
    const infos = Array.from({ length: MAX_V1_SIGNER_INFOS + 1 }, () =>
      signerInfo({ names: LEAF_CERTIFICATE }),
    );
    expect(
      errorOf(
        signedDataBlock({
          certificates: [LEAF_CERTIFICATE],
          signerInfos: infos,
        }),
      ).kind,
    ).toBe("budget-exceeded");
    const flood = new Uint8Array(2 * (MAX_ASN1_ELEMENTS + 1)).fill(0);
    for (let i = 0; i < flood.length; i += 2) flood[i] = 0x05;
    expect(
      errorOf(
        signedDataBlock({
          certificates: [],
          signerInfos: [tlv(0x30, flood)],
        }),
      ),
    ).toEqual({
      kind: "budget-exceeded",
      resource: "asn1-elements",
      limit: MAX_ASN1_ELEMENTS,
    });
    let nested: Uint8Array = Uint8Array.from([0x05, 0x00]);
    for (let i = 0; i < 64; i += 1) nested = indefinite(0x30, nested);
    expect(errorOf(nested)).toEqual({
      kind: "budget-exceeded",
      resource: "asn1-depth",
      limit: 32,
    });
  });
});

it.each([
  [
    "definite",
    tlv(0x24, tlv(0x04, Uint8Array.of(1)), tlv(0x04, Uint8Array.of(2, 3))),
  ],
  [
    "indefinite",
    indefinite(
      0x24,
      tlv(0x04, Uint8Array.of(1)),
      tlv(0x04, Uint8Array.of(2, 3)),
    ),
  ],
])("accepts %s constructed BER signature OCTET STRINGs", (_form, signature) => {
  const block = decoded(
    signedDataBlock({
      certificates: [LEAF_CERTIFICATE],
      signerInfos: [signerInfo({ names: LEAF_CERTIFICATE, signature })],
    }),
  );
  expect(block.certificates.map(sha256)).toEqual([LEAF_SHA256]);
  expect(block.signerInfos[0]?.certificateIndex).toBe(0);
});

it.each([
  ["primitive", tlv(0x80, LEAF_KEY_IDENTIFIER)],
  ["constructed", tlv(0xa0, tlv(0x04, LEAF_KEY_IDENTIFIER))],
])(
  "names the leaf a %s subjectKeyIdentifier SignerIdentifier identifies",
  (_form, identifier) => {
    const block = decoded(
      signedDataBlock({
        certificates: [LEAF_CERTIFICATE],
        signerInfos: [signerInfo({ names: LEAF_CERTIFICATE, identifier })],
      }),
    );
    expect(block.signerInfos).toEqual([
      {
        identifiedBy: "subject-key-identifier",
        certificateIndex: 0,
        digestAlgorithmOid: OID_SHA256,
        signatureAlgorithmOid: OID_ECDSA_SHA256,
      },
    ]);
  },
);

it("rejects non-OCTET children inside a constructed subjectKeyIdentifier", () => {
  expect(
    errorOf(
      signedDataBlock({
        certificates: [LEAF_CERTIFICATE],
        signerInfos: [
          signerInfo({
            names: LEAF_CERTIFICATE,
            identifier: tlv(0xa0, tlv(0x02, Uint8Array.of(1))),
          }),
        ],
      }),
    ).kind,
  ).toBe("malformed-pkcs7");
});

it("rejects non-OCTET children inside a constructed signature", () => {
  expect(
    errorOf(
      signedDataBlock({
        certificates: [LEAF_CERTIFICATE],
        signerInfos: [
          signerInfo({
            names: LEAF_CERTIFICATE,
            signature: tlv(0x24, tlv(0x02, Uint8Array.of(1))),
          }),
        ],
      }),
    ).kind,
  ).toBe("malformed-pkcs7");
});

it.each([
  ["primitive", 0x04],
  ["constructed", 0x24],
] as const)(
  "rejects a high-bit four-octet BER length on a %s signature field",
  (_kind, tag) => {
    const signature = Uint8Array.of(tag, 0x84, 0x80, 0, 0, 0);
    expect(
      errorOf(
        signedDataBlock({
          certificates: [LEAF_CERTIFICATE],
          signerInfos: [signerInfo({ names: LEAF_CERTIFICATE, signature })],
        }),
      ),
    ).toEqual({
      kind: "malformed-pkcs7",
      detail: "ASN.1 value exceeds its parent.",
    });
  },
);

it("matches supported issuer strings across encodings and RDN attribute order, preserving changed-name and serial controls", () => {
  const attribute = (id: string, tag: number, value: string) =>
    tlv(0x30, oid(id), tlv(tag, Buffer.from(value)));
  const name = (...attributes: Uint8Array[]) =>
    tlv(0x30, tlv(0x31, ...attributes));
  const issuer = name(
    attribute("2.5.4.3", 0x13, "REA Root"),
    attribute("2.5.4.10", 0x0c, "REA"),
  );
  const equivalent = name(
    attribute("2.5.4.10", 0x13, "rea"),
    attribute("2.5.4.3", 0x0c, " rea  root "),
  );
  const certificate = withIssuer(LEAF_CERTIFICATE, issuer);
  const identify = (selected: Uint8Array) =>
    decoded(
      signedDataBlock({
        certificates: [certificate],
        signerInfos: [signerInfo({ names: selected })],
      }),
    ).signerInfos[0]?.certificateIndex;
  expect(identify(withIssuer(LEAF_CERTIFICATE, equivalent))).toBe(0);
  expect(
    identify(
      withIssuer(LEAF_CERTIFICATE, name(attribute("2.5.4.3", 0x0c, "Other"))),
    ),
  ).toBeNull();
  expect(identify(withIssuer(ROOT_CERTIFICATE, equivalent))).toBeNull();
  expect(
    identify(
      withIssuer(
        LEAF_CERTIFICATE,
        name(attribute("2.5.4.3", 0x14, "REA Root")),
      ),
    ),
  ).toBeNull();
});

it("matches v1 signer serials by signed INTEGER value, preserving raw certificates", () => {
  const identify = (certificate: Uint8Array, serial: Uint8Array) => {
    const block = decoded(
      signedDataBlock({
        certificates: [certificate],
        signerInfos: [signerInfo({ names: certificate, serial })],
      }),
    );
    expect(block.certificates.map((value) => Buffer.from(value))).toEqual([
      Buffer.from(certificate),
    ]);
    return block.signerInfos[0]?.certificateIndex;
  };

  expect(identify(LEAF_CERTIFICATE, Uint8Array.of(0x00, 0x12, 0x34))).toBe(0);
  expect(
    identify(
      withSerial(LEAF_CERTIFICATE, tlv(0x02, Uint8Array.of(0xff))),
      Uint8Array.of(0xff, 0xff),
    ),
  ).toBe(0);
  for (const [canonical, padded] of [
    [Uint8Array.of(0x12, 0x34), Uint8Array.of(0x00, 0x00, 0x12, 0x34)],
    [Uint8Array.of(0xff), Uint8Array.of(0xff, 0xff, 0xff)],
  ] as const) {
    const canonicalCertificate = withSerial(
      LEAF_CERTIFICATE,
      tlv(0x02, canonical),
    );
    const paddedCertificate = withSerial(LEAF_CERTIFICATE, tlv(0x02, padded));
    expect(identify(canonicalCertificate, padded)).toBe(0);
    expect(identify(paddedCertificate, canonical)).toBe(0);
    expect(identify(paddedCertificate, padded)).toBe(0);
  }
  expect(
    identify(
      withSerial(LEAF_CERTIFICATE, tlv(0x02, Uint8Array.of(0x00, 0x80))),
      Uint8Array.of(0x80),
    ),
  ).toBeNull();
  expect(
    identify(
      withSerial(LEAF_CERTIFICATE, tlv(0x02, Uint8Array.of(0xff, 0x7f))),
      Uint8Array.of(0x7f),
    ),
  ).toBeNull();
});

it("keeps exact issuer identity when its comparison key cannot be interpreted", () => {
  const unsupported = tlv(
    0x30,
    tlv(
      0x31,
      tlv(
        0x30,
        tlv(0x06, Buffer.alloc(65, 1)),
        tlv(0x0c, Buffer.from("opaque")),
      ),
    ),
  );
  const certificate = withIssuer(LEAF_CERTIFICATE, unsupported);
  const block = decoded(
    signedDataBlock({
      certificates: [certificate],
      signerInfos: [signerInfo({ names: certificate })],
    }),
  );
  expect(block.signerInfos[0]?.certificateIndex).toBe(0);
});

it.each([0, 1])(
  "refuses a non-minimal PKCS#7 content OID at subidentifier %i",
  (at) => {
    const block = signedDataBlock({
      certificates: [LEAF_CERTIFICATE],
      signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
    });
    const contentAt = block[1]! > 0x80 ? 2 + (block[1]! & 0x7f) : 2;
    const signedDataOid = oid("1.2.840.113549.1.7.2");
    expect(block.subarray(contentAt, contentAt + signedDataOid.length)).toEqual(
      signedDataOid,
    );
    const content = signedDataOid.subarray(2);
    const paddedOid = tlv(
      0x06,
      content.subarray(0, at),
      Uint8Array.of(0x80),
      content.subarray(at),
    );
    const malformedBlock = indefinite(
      0x30,
      paddedOid,
      block.subarray(contentAt + signedDataOid.length),
    );
    expect(decodeV1SignatureBlock(malformedBlock)).toMatchObject({
      ok: false,
      error: { kind: "malformed-pkcs7" },
    });
  },
);

it("keeps a valid constructed CMS content depth refusal distinct from malformed input", () => {
  let content = tlv(0x04, Uint8Array.of(1));
  const block = () =>
    signedDataBlock({
      certificates: [LEAF_CERTIFICATE],
      signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
      encapsulatedContent: content,
    });
  expect(decodeV1SignatureBlock(block()).ok).toBe(true);
  for (let depth = 0; depth < 40; depth += 1)
    content = indefinite(0x24, content);
  expect(errorOf(block())).toEqual({
    kind: "budget-exceeded",
    resource: "asn1-depth",
    limit: 32,
  });
});

it("preserves the canonical OID byte allowance for a valid unknown digest algorithm", () => {
  const algorithm = tlv(
    0x06,
    Uint8Array.from([0x2a, ...Array<number>(64).fill(0)]),
  );
  expect(
    errorOf(
      signedDataBlock({
        certificates: [LEAF_CERTIFICATE],
        signerInfos: [
          signerInfo({
            names: LEAF_CERTIFICATE,
            digestAlgorithmOid: algorithm,
          }),
        ],
        digestAlgorithmOid: algorithm,
      }),
    ),
  ).toEqual({ kind: "budget-exceeded", resource: "oid-bytes", limit: 64 });
});

it("names no certificate whose extensions repeat subjectKeyIdentifier", () => {
  // RFC 5280 §4.2 allows each extension once; neither identifier is chosen.
  const named = (certificate: Uint8Array) =>
    decoded(
      signedDataBlock({
        certificates: [certificate],
        signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
      }),
    );
  const single = withSubjectKeyIdentifiers(
    LEAF_CERTIFICATE,
    Buffer.alloc(20, 1),
  );
  expect(named(single).signerInfos[0]?.certificateIndex).toBe(0);
  const repeated = withSubjectKeyIdentifiers(
    LEAF_CERTIFICATE,
    Buffer.alloc(20, 1),
    Buffer.alloc(20, 2),
  );
  const block = named(repeated);
  expect(block.signerInfos[0]?.certificateIndex).toBeNull();
  expect(block.certificates.map(sha256)).toEqual([sha256(repeated)]);
});

describe("CMS encapsulated content type", () => {
  const block = (encapsulatedContentType: Uint8Array) =>
    signedDataBlock({
      encapsulatedContentType,
      certificates: [LEAF_CERTIFICATE],
      signerInfos: [signerInfo({ names: LEAF_CERTIFICATE })],
    });

  it.each([
    ["missing", new Uint8Array(), "eContentType is missing"],
    [
      "mistagged",
      tlv(0x04, Uint8Array.of(0x2a)),
      "eContentType has tag 0x4, expected 0x6",
    ],
    ["empty", tlv(0x06), "eContentType is empty"],
    [
      "truncated",
      tlv(0x06, Uint8Array.of(0x2a, 0x81)),
      "eContentType is truncated",
    ],
    [
      "non-minimal",
      tlv(0x06, Uint8Array.of(0x2a, 0x80, 0)),
      "eContentType is non-minimal",
    ],
  ] as const)(
    "refuses a %s identifier on detached content",
    (_kind, encoded, detail) => {
      expect(errorOf(block(encoded))).toEqual({
        kind: "malformed-pkcs7",
        detail,
      });
    },
  );

  it("uses the CMS identifier allowance without restricting the content type to a known value", () => {
    const encoded = (size: number) => tlv(0x06, new Uint8Array(size).fill(1));
    expect(decoded(block(encoded(64))).signerInfos).toMatchObject([
      { identifiedBy: "issuer-and-serial", certificateIndex: 0 },
    ]);
    expect(errorOf(block(encoded(65)))).toEqual({
      kind: "budget-exceeded",
      resource: "oid-bytes",
      limit: 64,
    });
  });
});
