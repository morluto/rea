import { expect, it } from "vitest";

import {
  countDebianRelationshipItems,
  debArMemberRole,
  debArchiveCompressionFromName,
  MAX_DEB_RELATIONSHIP_ALTERNATIVES,
  parseDebianDependency,
  parseDebianRelationshipField,
  parseDebianVersion,
} from "./debPackage.js";

it.each([
  ["1:2.03-1", 1, "2.03", "1"],
  ["2.03", null, "2.03", null],
  ["1.0-1ubuntu2", null, "1.0", "1ubuntu2"],
  ["000:2.0", 0, "2.0", null],
  ["-0:2.0", 0, "2.0", null],
  ["+1:2.0", 1, "2.0", null],
  ["2147483647:2.03:4-1", 2_147_483_647, "2.03:4", "1"],
] as const)(
  "splits Debian version %s without inventing missing parts",
  (raw, epoch, upstream, revision) => {
    expect(parseDebianVersion(raw)).toEqual({
      version: { raw, epoch, upstream, revision },
      issue: null,
    });
  },
);

it.each([" ", "\t"])(
  "reports internal Debian version whitespace %j",
  (space) => {
    const raw = `1:1.2${space}beta-3`;
    expect(parseDebianVersion(` ${raw} `)).toEqual({
      version: { raw, epoch: 1, upstream: `1.2${space}beta`, revision: "3" },
      issue: "Version contains internal whitespace.",
    });
  },
);

it("parses relationship alternatives, operators, and architecture qualifiers", () => {
  expect(parseDebianDependency("libc6 (>= 2.34)")).toEqual({
    name: "libc6",
    arch_qualifier: null,
    operator: ">=",
    version: "2.34",
    arch_restriction: null,
  });
  expect(parseDebianDependency("python3:any")).toEqual({
    name: "python3",
    arch_qualifier: "any",
    operator: null,
    version: null,
    arch_restriction: null,
  });
  expect(parseDebianDependency("foo [amd64 i386]")).toEqual({
    name: "foo",
    arch_qualifier: null,
    operator: null,
    version: null,
    arch_restriction: {
      negated: false,
      architectures: ["amd64", "i386"],
    },
  });
  expect(parseDebianDependency("bar (>= 1.0) [!armel]")).toEqual({
    name: "bar",
    arch_qualifier: null,
    operator: ">=",
    version: "1.0",
    arch_restriction: { negated: true, architectures: ["armel"] },
  });
  expect(
    parseDebianRelationshipField(
      "libc6 (>= 2.34), python3:any | python3-minimal (>= 3.11)",
    ).groups,
  ).toEqual([
    [
      {
        name: "libc6",
        arch_qualifier: null,
        operator: ">=",
        version: "2.34",
        arch_restriction: null,
      },
    ],
    [
      {
        name: "python3",
        arch_qualifier: "any",
        operator: null,
        version: null,
        arch_restriction: null,
      },
      {
        name: "python3-minimal",
        arch_qualifier: null,
        operator: ">=",
        version: "3.11",
        arch_restriction: null,
      },
    ],
  ]);
});

it("reads the obsolete < and > operators as dpkg does and keeps what was written", () => {
  const unrestricted = { arch_qualifier: null, arch_restriction: null };
  expect(
    parseDebianRelationshipField(
      "libold (< 2.0), libnew (>1:1.0-2) | libalt (>= 1.0), libbad (<> 3.0)",
    ),
  ).toEqual({
    groups: [
      [
        {
          ...unrestricted,
          name: "libold",
          operator: "<=",
          obsolete_operator: "<",
          version: "2.0",
        },
      ],
      [
        {
          ...unrestricted,
          name: "libnew",
          operator: ">=",
          obsolete_operator: ">",
          version: "1:1.0-2",
        },
        {
          ...unrestricted,
          name: "libalt",
          operator: ">=",
          version: "1.0",
        },
      ],
    ],
    unreadCount: 1,
    firstUnread: "libbad (<> 3.0)",
  });
});

it.each(["==", "=>", "<<<", ">>>", "<=>", "<= >", "> >", "= ="])(
  "does not split %s into a valid comparison and a version",
  (operator) => {
    const malformed = `libold (${operator}2.0)`;
    const field = parseDebianRelationshipField(
      `${malformed} | libnew (>= 1.0)`,
    );
    expect(field).toMatchObject({
      groups: [[{ name: "libnew", operator: ">=", version: "1.0" }]],
      unreadCount: 1,
      firstUnread: malformed,
    });
  },
);

it("classifies ar member roles and compression from stored names", () => {
  expect(debArMemberRole("debian-binary")).toBe("debian-binary");
  expect(debArMemberRole("control.tar.gz")).toBe("control");
  expect(debArMemberRole("data.tar.zst")).toBe("data");
  expect(debArMemberRole("_gpgorigin")).toBe("unknown");
  expect(debArchiveCompressionFromName("control.tar")).toBe("none");
  expect(debArchiveCompressionFromName("data.tar.gz")).toBe("gzip");
  expect(debArchiveCompressionFromName("control.tar.zst")).toBe("zstd");
  expect(debArchiveCompressionFromName("data.tar.xz")).toBe("xz");
});

it("reads hyphenated architecture qualifiers", () => {
  expect(parseDebianDependency("libfoo:kfreebsd-amd64")).toMatchObject({
    name: "libfoo",
    arch_qualifier: "kfreebsd-amd64",
  });
});

it("returns relationship alternatives it cannot read, as written", () => {
  expect(
    parseDebianRelationshipField("libc6 (>= 2.34), libbar (2.0) | libbaz"),
  ).toEqual({
    groups: [
      [
        {
          name: "libc6",
          arch_qualifier: null,
          operator: ">=",
          version: "2.34",
          arch_restriction: null,
        },
      ],
      [
        {
          name: "libbaz",
          arch_qualifier: null,
          operator: null,
          version: null,
          arch_restriction: null,
        },
      ],
    ],
    unreadCount: 1,
    firstUnread: "libbar (2.0)",
  });
});

it("counts nested architecture and build profile list items under the relationship budget before splitting", () => {
  expect(
    countDebianRelationshipItems(
      "libc6 (<< 2.35), foo [amd64 i386] <nocheck nodoc> | bar (>= 1.0)",
    ),
  ).toBe(7);

  expect(countDebianRelationshipItems("aa (>= 1 | bb")).toBe(2);
  expect(countDebianRelationshipItems("aa [amd64 | bb", 2)).toBe(3);

  const oversizedArchs = `aa [${Array(MAX_DEB_RELATIONSHIP_ALTERNATIVES).fill("a").join(" ")}]`;
  expect(
    countDebianRelationshipItems(
      oversizedArchs,
      MAX_DEB_RELATIONSHIP_ALTERNATIVES,
    ),
  ).toBe(MAX_DEB_RELATIONSHIP_ALTERNATIVES + 1);

  const oversizedProfiles = `aa <${Array(MAX_DEB_RELATIONSHIP_ALTERNATIVES).fill("a").join(" ")}>`;
  expect(
    countDebianRelationshipItems(
      oversizedProfiles,
      MAX_DEB_RELATIONSHIP_ALTERNATIVES,
    ),
  ).toBe(MAX_DEB_RELATIONSHIP_ALTERNATIVES + 1);

  expect(parseDebianDependency("aa [amd64 i386]", 2)).toEqual({
    name: "aa",
    arch_qualifier: null,
    operator: null,
    version: null,
    arch_restriction: {
      negated: false,
      architectures: ["amd64", "i386"],
    },
  });
  expect(parseDebianDependency("aa [amd64 i386 arm64]", 2)).toBeNull();
  expect(
    parseDebianDependency(
      `aa [${Array(MAX_DEB_RELATIONSHIP_ALTERNATIVES + 1)
        .fill("a")
        .join(" ")}]`,
    ),
  ).toBeNull();
});

it("rejects empty or double-negated architecture restriction tokens", () => {
  expect(parseDebianDependency("foo [!]")).toBeNull();
  expect(parseDebianDependency("foo [!amd64 !]")).toBeNull();
  expect(parseDebianDependency("foo [!!amd64]")).toBeNull();
  expect(parseDebianRelationshipField("foo [!], bar (>= 1.0)")).toEqual({
    groups: [
      [
        {
          name: "bar",
          arch_qualifier: null,
          operator: ">=",
          version: "1.0",
          arch_restriction: null,
        },
      ],
    ],
    unreadCount: 1,
    firstUnread: "foo [!]",
  });
});
