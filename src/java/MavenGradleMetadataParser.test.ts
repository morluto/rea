import { expectXmlElementDepthRefusal } from "../../tests/support/expectXmlElementDepthRefusal.js";
import {
  ArtifactDocumentProbe,
  recognizeArtifactDocument,
} from "../domain/artifactDocument.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { SaxesParser } from "saxes";
import { DOMParser } from "@xmldom/xmldom";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  mavenGradleMetadataSchema,
  mavenGradleReportLimits,
} from "../domain/java/mavenGradleMetadata.js";
import {
  gradleArtifactSelectorFixtures,
  gradleModuleFixture,
  mavenPomFixture,
  mavenPropertyValuesFixture,
  qualifiedMavenPropertiesFixture,
} from "./MavenGradleMetadata.fixture.js";
import { MavenGradleMetadataProvider } from "./MavenGradleMetadataProvider.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { XML_ELEMENT_DEPTH_LIMIT } from "../domain/xmlDocument.js";
import { parseMavenGradleMetadata } from "./MavenGradleMetadataParser.js";

const parse = (source: string | Buffer, path = "/artifacts/pom.xml") => {
  const bytes = Buffer.from(source);
  const report = parseMavenGradleMetadata(bytes, {
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  });
  return mavenGradleMetadataSchema.parse(report);
};

it("preserves an opaque XML counting failure without allocating a DOM", () => {
  const cause = new Error("controlled XML counter failure");
  const syntax = vi
    .spyOn(SaxesParser.prototype, "write")
    .mockImplementationOnce(() => {
      throw cause;
    });
  const dom = vi.spyOn(DOMParser.prototype, "parseFromString");
  try {
    let failure: unknown;
    try {
      parse(mavenPomFixture);
    } catch (caught) {
      failure = caught;
    }
    expect(failure).toBe(cause);
    expect(dom).not.toHaveBeenCalled();
  } finally {
    syntax.mockRestore();
    dom.mockRestore();
  }
});

const expectFailure = (
  source: string | Uint8Array,
  kind: "malformed" | "unsupported" | "limit",
  path = "/artifacts/selected",
): ParseFailureError => {
  const bytes =
    typeof source === "string" ? Buffer.from(source, "utf8") : source;
  try {
    parseMavenGradleMetadata(bytes, {
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
  } catch (cause) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    expect(cause.failure.kind).toBe(kind);
    return cause;
  }
  throw new Error(`Expected metadata to be ${kind}`);
};

it("classifies a Maven qualifier with parentheses as a literal version", () => {
  const report = parse(`
    <project><modelVersion>4.0.0</modelVersion>
      <groupId>example</groupId><artifactId>consumer</artifactId><version>1</version>
      <dependencies>
        <dependency><groupId>example</groupId><artifactId>literal</artifactId><version>1.0-release(build)</version></dependency>
        <dependency><groupId>example</groupId><artifactId>range</artifactId><version>(,2.0]</version></dependency>
      </dependencies>
    </project>
  `);
  expect(
    report.dependencies.map(({ version, version_kind }) => [
      version,
      version_kind,
    ]),
  ).toEqual([
    ["1.0-release(build)", "literal"],
    ["(,2.0]", "range"],
  ]);
});

it("reads Maven coordinates, parent, BOM import, exclusions, ranges and unresolved properties", () => {
  const report = parse(mavenPomFixture);
  expect(report.format).toBe("maven-pom");
  expect(report.coordinates).toEqual({
    group_id: null,
    artifact_id: "demo",
    version: "${revision}",
    packaging: "jar",
  });
  expect(report.parent).toEqual({
    group_id: "com.example",
    artifact_id: "demo-parent",
    version: "9.0.0",
    packaging: null,
    relative_path: "../pom.xml",
    relative_path_declared: true,
  });
  expect(report.properties).toEqual([
    { name: "revision", value: "1.2.3", value_credentials_redacted: false },
    {
      name: "jackson.version",
      value: "2.17.2",
      value_credentials_redacted: false,
    },
  ]);
  expect(report.dependency_management).toEqual([
    expect.objectContaining({
      group_id: "org.springframework.boot",
      artifact_id: "spring-boot-dependencies",
      version: "3.3.4",
      version_kind: "literal",
      type: "pom",
      scope: "import",
      bom_import: true,
      origin: "dependencyManagement",
    }),
    expect.objectContaining({
      group_id: "com.fasterxml.jackson.core",
      artifact_id: "jackson-databind",
      version: "${jackson.version}",
      version_kind: "property",
      origin: "dependencyManagement",
      bom_import: false,
    }),
  ]);
  expect(report.dependencies).toEqual([
    expect.objectContaining({
      group_id: "com.fasterxml.jackson.core",
      artifact_id: "jackson-databind",
      version: null,
      version_kind: "missing",
      scope: "compile",
      optional: false,
      optional_spelling: "false",
      origin: "dependencies",
      exclusions: [
        {
          group_id: "com.fasterxml.jackson.core",
          artifact_id: "jackson-annotations",
        },
      ],
    }),
    expect.objectContaining({
      group_id: "org.junit.jupiter",
      artifact_id: "junit-jupiter",
      version: "[5.10,6.0)",
      version_kind: "range",
      scope: "test",
    }),
  ]);
  expect(report.unresolved).toEqual(
    expect.arrayContaining([
      {
        kind: "parent-coordinate",
        reference: "parent.group_id",
        field: "group_id",
        owner: "project",
        index: null,
      },
      {
        kind: "property",
        reference: "${revision}",
        field: "version",
        owner: "project",
        index: null,
      },
      {
        kind: "property",
        reference: "${jackson.version}",
        field: "version",
        owner: "dependency_management",
        index: 1,
      },
      {
        kind: "missing-coordinate",
        reference: "dependency.version",
        field: "version",
        owner: "dependency",
        index: 0,
      },
    ]),
  );
  expect(report.gradle).toBeNull();
  expect(report.coverage.status).toBe("complete");
  expect(report.limitations.join(" ")).toMatch(
    /without running Maven or Gradle/u,
  );
  expect(report.limitations.join(" ")).toMatch(/parent POM was not read/u);
});

it("keeps a Gradle component's metadata location separate from variant redirects", () => {
  const location = "../../library/1.0/library-1.0.module";
  const component = { group: "example", module: "library", version: "1.0" };
  const inspect = (extra: Record<string, unknown>) =>
    parse(JSON.stringify({ formatVersion: "1.1", ...extra }));
  const report = inspect({ component: { ...component, url: location } });
  expect(report.gradle).toMatchObject({
    component_metadata: { url: location, url_credentials_redacted: false },
    variants: [],
  });
  const legacy = {
    ...report,
    gradle: { format_version: "1.1", created_by_gradle: null, variants: [] },
  };
  expect(mavenGradleMetadataSchema.parse(legacy)).toEqual(legacy);
  expect(inspect({}).gradle).not.toHaveProperty("component_metadata");
  const malformed = inspect({ component: { ...component, url: 42 } });
  expect(malformed.gradle).not.toHaveProperty("component_metadata");
  expect(malformed.limitations.join(" ")).toContain("component.url");
});

it("reads Gradle component coordinates, variants, exclusions and platform constraints", () => {
  const report = parse(gradleModuleFixture, "/artifacts/demo-1.2.3.module");
  expect(report.format).toBe("gradle-module");
  expect(report.coordinates).toEqual({
    group_id: "com.example",
    artifact_id: "demo",
    version: "1.2.3",
    packaging: null,
  });
  expect(report.parent).toBeNull();
  expect(report.gradle).toEqual({
    format_version: "1.1",
    component_metadata: null,
    created_by_gradle: "8.10.2",
    variants: [
      {
        name: "apiElements",
        category: "library",
        usage: "java-api",
        available_at: null,
        dependency_count: 1,
        constraint_count: 0,
      },
      {
        name: "runtimeElements",
        category: "library",
        usage: "java-runtime",
        available_at: null,
        dependency_count: 0,
        constraint_count: 1,
      },
      {
        name: "demoPlatform",
        category: "platform",
        usage: null,
        available_at: null,
        dependency_count: 0,
        constraint_count: 1,
      },
    ],
  });
  expect(report.dependencies).toEqual([
    expect.objectContaining({
      group_id: "com.fasterxml.jackson.core",
      artifact_id: "jackson-databind",
      version: "2.17.2",
      version_kind: "literal",
      origin: "variant-dependencies",
      variant: "apiElements",
      platform: false,
      exclusions: [
        {
          group_id: "com.fasterxml.jackson.core",
          artifact_id: "jackson-annotations",
        },
      ],
      gradle_version: {
        requires: "2.17.2",
        prefers: null,
        strictly: null,
        rejects: [],
      },
    }),
  ]);
  expect(report.dependency_management).toEqual([
    expect.objectContaining({
      group_id: "org.slf4j",
      artifact_id: "slf4j-api",
      version: "2.0.16",
      origin: "variant-constraints",
      variant: "runtimeElements",
      platform: false,
    }),
    expect.objectContaining({
      group_id: "com.fasterxml.jackson.core",
      artifact_id: "jackson-databind",
      version: "[2.17,2.18)",
      version_kind: "range",
      origin: "variant-constraints",
      variant: "demoPlatform",
      platform: true,
      gradle_version: {
        requires: null,
        prefers: null,
        strictly: "[2.17,2.18)",
        rejects: [],
      },
    }),
  ]);
  expect(report.limitations.join(" ")).toMatch(/available-at coordinates/u);
});

it("keeps a dependency's requested category separate from its containing variant", () => {
  const report = parse(
    JSON.stringify({
      formatVersion: "1.1",
      component: {
        group: "org.junit.jupiter",
        module: "junit-jupiter-api",
        version: "5.11.0",
      },
      variants: ["apiElements", "runtimeElements"].map((name) => ({
        name,
        attributes: { "org.gradle.category": "library" },
        dependencies: [
          {
            group: "org.junit",
            module: "junit-bom",
            version: { requires: "5.11.0" },
            attributes: { "org.gradle.category": "platform" },
          },
          { group: "org.junit.platform", module: "junit-platform-commons" },
        ],
      })),
    }),
  );
  for (const variant of ["apiElements", "runtimeElements"]) {
    const rows = report.dependencies.filter((row) => row.variant === variant);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      artifact_id: "junit-bom",
      platform: false,
      requested_category: "platform",
    });
    expect(rows[1]).not.toHaveProperty("requested_category");
  }
});

it("lists every property in a compound CI-friendly version", () => {
  const report = parse(`<project>
  <groupId>com.example</groupId>
  <artifactId>demo</artifactId>
  <version>\${revision}\${sha1}\${changelist}</version>
</project>`);
  expect(report.coordinates.version).toBe("${revision}${sha1}${changelist}");
  expect(
    report.unresolved.filter(
      (entry) => entry.owner === "project" && entry.field === "version",
    ),
  ).toEqual(
    ["${revision}", "${sha1}", "${changelist}"].map((reference) => ({
      kind: "property",
      reference,
      field: "version",
      owner: "project",
      index: null,
    })),
  );
});

it("removes credentials from Gradle available-at URLs", () => {
  const report = parse(
    JSON.stringify({
      formatVersion: "1.1",
      component: { group: "com.example", module: "demo", version: "1.0.0" },
      variants: [
        {
          name: "secret",
          "available-at": {
            url: "https://user:password@repo.example/demo-jvm/1.0.0/demo-jvm-1.0.0.module",
            group: "com.example",
            module: "demo-jvm",
            version: "1.0.0",
          },
        },
        {
          name: "relative",
          "available-at": {
            url: "../../demo-jvm/1.0.0/demo-jvm-1.0.0.module",
            group: "com.example",
            module: "demo-jvm",
            version: "1.0.0",
          },
        },
      ],
    }),
    "/artifacts/demo-1.0.0.module",
  );
  const urls = report.gradle?.variants.map((variant) => ({
    url: variant.available_at?.url,
    redacted: variant.available_at?.url_credentials_redacted,
  }));
  expect(urls).toEqual([
    {
      url: "https://repo.example/demo-jvm/1.0.0/demo-jvm-1.0.0.module",
      redacted: true,
    },
    { url: "../../demo-jvm/1.0.0/demo-jvm-1.0.0.module", redacted: false },
  ]);
  expect(JSON.stringify(report)).not.toContain("password");
});

it("removes credentials from POM property values", () => {
  const report = parse(`<project>
  <modelVersion>4.0.0</modelVersion>
  <artifactId>demo</artifactId>
  <properties>
    <repo.url>https://user:password@repo.example/maven</repo.url>
    <mirror.url>https://repo.example/mirror</mirror.url>
    <owner>user@example.com</owner>
  </properties>
</project>`);
  expect(report.properties).toEqual([
    {
      name: "repo.url",
      value: "https://repo.example/maven",
      value_credentials_redacted: true,
    },
    {
      name: "mirror.url",
      value: "https://repo.example/mirror",
      value_credentials_redacted: false,
    },
    {
      name: "owner",
      value: "user@example.com",
      value_credentials_redacted: false,
    },
  ]);
  expect(JSON.stringify(report)).not.toContain("password");
});

it("applies XML end-of-line handling to POM text", () => {
  const report = parse(
    "<project>\r\n  <modelVersion>4.0.0</modelVersion>\r\n  <artifactId>demo</artifactId>\r\n  <properties>\r\n    <banner>first\r\nsecond\rthird</banner>\r\n  </properties>\r\n</project>\r\n",
  );
  expect(report.properties).toEqual([
    {
      name: "banner",
      value: "first\nsecond\nthird",
      value_credentials_redacted: false,
    },
  ]);
});

it.each([
  ["&#xA0;", "\u00a0"],
  ["&#xFEFF;", "\ufeff"],
  ["&#x20;", ""],
])(
  "preserves declared POM version characters at a %s boundary",
  (reference, retained) => {
    const report = parse(`<project>
    <modelVersion>4.0.0</modelVersion>
    <groupId>example</groupId>
    <artifactId>demo</artifactId>
    <version>  ${reference}1.0${reference}  </version>
    <dependencies>
      <dependency>
        <groupId>example</groupId>
        <artifactId>library</artifactId>
        <version>  ${reference}2.0${reference}  </version>
      </dependency>
    </dependencies>
  </project>`);
    expect(report.coordinates.version).toBe(`${retained}1.0${retained}`);
    expect(report.dependencies[0]?.version).toBe(`${retained}2.0${retained}`);
  },
);

it("lists properties in packaging, scope, type and classifier", () => {
  const report = parse(`<project>
  <groupId>com.example</groupId>
  <artifactId>demo</artifactId>
  <version>1.0.0</version>
  <packaging>\${artifact.packaging}</packaging>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>lib</artifactId>
      <version>1.0.0</version>
      <scope>\${lib.scope}</scope>
      <type>\${lib.type}</type>
      <classifier>\${os}-\${arch}</classifier>
    </dependency>
  </dependencies>
</project>`);
  expect(report.unresolved).toEqual([
    {
      kind: "property",
      reference: "${artifact.packaging}",
      field: "packaging",
      owner: "project",
      index: null,
    },
    ...(
      [
        ["scope", "${lib.scope}"],
        ["type", "${lib.type}"],
        ["classifier", "${os}"],
        ["classifier", "${arch}"],
      ] as const
    ).map(([field, reference]) => ({
      kind: "property",
      reference,
      field,
      owner: "dependency",
      index: 0,
    })),
  ]);
});

it.each([
  ["LATEST", "dynamic"],
  ["RELEASE", "dynamic"],
  ["latest", "literal"],
  ["1.2.RELEASE", "literal"],
  ["${revision}", "property"],
])(
  "reports Maven selector %s as %s in both dependency lists",
  (version, versionKind) => {
    const dependencies = `<dependencies><dependency>
    <groupId>example</groupId><artifactId>library</artifactId>
    <version>${version}</version>
  </dependency></dependencies>`;
    const report = parse(`<project>
    <modelVersion>4.0.0</modelVersion>
    <groupId>example</groupId><artifactId>app</artifactId><version>1</version>
    <dependencyManagement>${dependencies}</dependencyManagement>
    ${dependencies}
  </project>`);
    for (const rows of [report.dependencies, report.dependency_management])
      expect(rows[0]).toMatchObject({ version, version_kind: versionKind });
  },
);

it.each([
  ["]1.0,2.0]", "range"],
  ["[1.0,2.0[", "range"],
  ["(,2.0]", "range"],
  ["[1.0,)", "range"],
  ["[1.0]", "range"],
  ["[1.0\u00a0beta,2.0]", "range"],
  ["[1.0\u2003beta]", "range"],
  ["[1.0\tbeta,2.0]", "literal"],
  ["[\t1.0,\r\n2.0 ]", "range"],
  ["[\u00a01.0 ,2.0]", "range"],
  ["[1.0 \u00a0,2.0]", "literal"],
  ["1.+", "dynamic"],
  ["latest.release", "dynamic"],
  ["latest.release.candidate", "dynamic"],
  ["LATEST", "literal"],
  ["RELEASE", "literal"],
  ["sdk[preview]", "literal"],
  ["[1.0,2.0", "literal"],
])("reports Gradle selector %s as %s", (requires, versionKind) => {
  const report = parse(
    JSON.stringify({
      formatVersion: "1.1",
      component: { group: "com.example", module: "demo", version: "1.0.0" },
      variants: [
        {
          name: "apiElements",
          dependencies: [
            { group: "com.example", module: "lib", version: { requires } },
          ],
        },
      ],
    }),
    "/artifacts/demo-1.0.0.module",
  );
  expect(report.dependencies[0]).toMatchObject({
    version: requires,
    version_kind: versionKind,
  });
});

it("keeps an empty relativePath and a property-spelled optional distinct from omission", () => {
  const report = parse(`<project>
  <parent>
    <groupId>com.example</groupId>
    <artifactId>demo-parent</artifactId>
    <version>1.0.0</version>
    <relativePath/>
  </parent>
  <artifactId>demo</artifactId>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>declared</artifactId>
      <version>1.0.0</version>
      <optional>\${dep.optional}</optional>
    </dependency>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>omitted</artifactId>
      <version>1.0.0</version>
    </dependency>
  </dependencies>
</project>`);
  expect(report.parent).toMatchObject({
    relative_path: null,
    relative_path_declared: true,
  });
  expect(report.dependencies).toEqual([
    expect.objectContaining({
      artifact_id: "declared",
      optional: null,
      optional_spelling: "${dep.optional}",
    }),
    expect.objectContaining({
      artifact_id: "omitted",
      optional: null,
      optional_spelling: null,
    }),
  ]);
  expect(report.unresolved).toContainEqual({
    kind: "property",
    reference: "${dep.optional}",
    field: "optional",
    owner: "dependency",
    index: 0,
  });

  const omitted = parse(`<project>
  <parent>
    <groupId>com.example</groupId>
    <artifactId>demo-parent</artifactId>
    <version>1.0.0</version>
  </parent>
  <artifactId>demo</artifactId>
</project>`);
  expect(omitted.parent).toMatchObject({
    relative_path: null,
    relative_path_declared: false,
  });
});

it("records unread profiles without activating them", () => {
  const report = parse(`<?xml version="1.0"?>
<project>
  <artifactId>demo</artifactId>
  <profiles>
    <profile>
      <id>extra</id>
      <dependencies>
        <dependency>
          <groupId>com.example</groupId>
          <artifactId>hidden</artifactId>
        </dependency>
      </dependencies>
    </profile>
  </profiles>
</project>
`);
  expect(report.dependencies).toEqual([]);
  expect(report.limitations.join(" ")).toMatch(/profiles are present/u);
});

const versionProperty = (reference: string, owner: string) => ({
  kind: "property",
  reference,
  field: "version",
  owner,
  index: owner === "project" ? null : 0,
});

it("preserves Unicode spacing in POM property values and removes credentials", () => {
  const report = parse(mavenPropertyValuesFixture);
  expect(
    report.properties.map(({ name, value, value_credentials_redacted }) => [
      name,
      value,
      value_credentials_redacted,
    ]),
  ).toEqual([
    ["revision", "\u00a01.2.3\u00a0", false],
    ["dependency.version", "\ufeff2.0\ufeff", false],
    ["marker", "\u00a0\ufeff", false],
    ["plain", "ordinary value", false],
    ["blank", null, false],
    ["mirror", "\u00a0https://example.invalid/repository\ufeff", true],
  ]);
  expect(report.unresolved).toEqual([
    versionProperty("${revision}", "project"),
    versionProperty("${dependency.version}", "dependency"),
  ]);
  expect(JSON.stringify(report)).not.toContain("fixture-password");
});

it("ignores foreign POM declarations and keeps qualified property names", () => {
  const report = parse(
    qualifiedMavenPropertiesFixture
      .replace("<groupId>", "<a:groupId>foreign</a:groupId><groupId>")
      .replace(
        "<dependencies>",
        "<dependencies><a:dependency><artifactId>foreign</artifactId></a:dependency>",
      ),
  );
  expect(report.coordinates.group_id).toBe("example");
  expect(report.dependencies).toHaveLength(1);
  expect(report.properties.map(({ name, value }) => [name, value])).toEqual([
    ["revision", "0"],
    ["a:revision", "11"],
    ["b:revision", "22"],
  ]);
  expect(report.unresolved).toEqual([
    versionProperty("${a:revision}", "project"),
    versionProperty("${b:revision}", "dependency"),
  ]);
});

it("reports a missing child artifact apart from inherited parent coordinates", () => {
  const report = parse(
    "<project><modelVersion>4.0.0</modelVersion><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent></project>",
  );
  expect(report.coordinates).toEqual({
    group_id: null,
    artifact_id: null,
    version: null,
    packaging: null,
  });
  expect(
    report.unresolved.map(({ kind, reference }) => [kind, reference]),
  ).toEqual([
    ["parent-coordinate", "parent.group_id"],
    ["missing-coordinate", "project.artifact_id"],
    ["parent-coordinate", "parent.version"],
  ]);
});

it("does not treat an import scope outside dependencyManagement as a BOM", () => {
  const report = parse(
    "<project><artifactId>demo</artifactId><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId><version>1</version><type>pom</type><scope>import</scope></dependency></dependencies></project>",
  );
  expect(report.dependencies).toMatchObject([
    { type: "pom", scope: "import", bom_import: false },
  ]);
});

it("reports the artifact a Gradle dependency selects as its POM does", () => {
  const rows = (source: string) =>
    parse(source).dependencies.map(({ artifact_id, classifier, type }) => [
      artifact_id,
      classifier,
      type,
    ]);
  const module = rows(gradleArtifactSelectorFixtures.module);
  expect(module).toEqual([
    ["netty-transport-native-epoll", "linux-x86_64", "jar"],
    ["netty-transport-native-epoll", "linux-aarch_64", "jar"],
    ["ext-only", null, "aar"],
    ["plain", null, null],
    ["natives", "natives-linux", "zip"],
  ]);
  const pom = rows(gradleArtifactSelectorFixtures.pom);
  expect(pom).toHaveLength(module.length);
  expect(pom).toEqual(
    expect.arrayContaining(
      module.map(([name, classifier, type]) => [
        name,
        classifier,
        type === "jar" ? null : type,
      ]),
    ),
  );
});

const encodedPom = (encoding: string, bytes: BufferEncoding) =>
  Buffer.from(
    `<?xml version="1.0" encoding="${encoding}"?><project><artifactId>demo</artifactId><properties><greeting>caf\u00e9 \u00c5</greeting></properties></project>`,
    bytes,
  );

it.each([
  ["ISO-8859-1", encodedPom("ISO-8859-1", "latin1")],
  ["BOM-less UTF-16LE", encodedPom("UTF-16LE", "utf16le")],
  ["BOM-less UTF-16BE", encodedPom("Utf-16Be", "utf16le").swap16()],
  [
    "BOM-marked UTF-16",
    Buffer.concat([Buffer.of(0xff, 0xfe), encodedPom("UTF-16", "utf16le")]),
  ],
])("reads a POM in %s", (_encoding, bytes) => {
  for (let split = 1; split <= bytes.length; split += 1) {
    const prefix = bytes.subarray(0, split);
    const input = new ArtifactDocumentProbe(bytes.length);
    input.write(prefix);
    input.write(bytes.subarray(split));
    expect(input.finish(bytes.length)).toBe("maven-pom");
    expect(
      recognizeArtifactDocument({ prefix, fileSize: bytes.length }),
    ).toEqual({
      state: split === bytes.length ? "recognized" : "needs-input",
      format: "maven-pom",
    });
  }
  expect(parse(bytes).properties).toMatchObject([
    { name: "greeting", value: "caf\u00e9 \u00c5" },
  ]);
});

it("does not recognize a POM when an unmarked declaration contradicts the byte order", () => {
  for (const bytes of [
    encodedPom("UTF-16LE", "utf16le").swap16(),
    encodedPom("UTF-16BE", "utf16le"),
  ]) {
    const probe = new ArtifactDocumentProbe(bytes.length);
    for (const byte of bytes) probe.write(Uint8Array.of(byte));
    expect(probe.finish(bytes.length)).toBeNull();
    expect(
      recognizeArtifactDocument({ prefix: bytes, fileSize: bytes.length }),
    ).toBeUndefined();
    expect(() => parse(bytes)).toThrow(ParseFailureError);
  }
});

it("refuses a POM in an XML encoding this reader does not decode", () => {
  expect(() => parse(encodedPom("windows-1252", "latin1"))).toThrow(
    expect.objectContaining({
      kind: "unsupported",
      message: expect.stringContaining(
        "Unsupported XML encoding declaration: windows-1252.",
      ),
    }),
  );
});

it.each([
  '<version>1<x:ignored xmlns:x="urn:example"/>2</version>',
  "<properties><revision>1<ignored/>2</revision></properties>",
])("refuses markup inside a POM value: %s", (field) => {
  expect(() =>
    parse(`<project><artifactId>demo</artifactId>${field}</project>`),
  ).toThrow(/must contain text without nested elements/u);
});

it("refuses malformed XML as invalid format", () => {
  expectFailure("<project><artifactId>demo</project>", "malformed");
});

it("refuses a document type declaration", () => {
  expectFailure(
    `<!DOCTYPE project><project><artifactId>demo</artifactId></project>`,
    "unsupported",
  );
});

it.each([
  "<module><artifactId>demo</artifactId></module>",
  '<project xmlns:ext="urn:example"><ext:artifactId>demo</ext:artifactId></project>',
  '<project xmlns="https://maven.apache.org/POM/4.1.0"><artifactId>demo</artifactId></project>',
  '<project xmlns="https://maven.apache.org/POM/4.0.0/"><artifactId>demo</artifactId></project>',
])("refuses XML that is not a Maven project: %s", (source) => {
  expectFailure(source, "unsupported");
});

it.each([
  ["4.0.0", "http://maven.apache.org/POM/4.0.0"],
  ["4.1.0", "http://maven.apache.org/POM/4.1.0"],
  ["4.0.0", "https://maven.apache.org/POM/4.0.0"],
])(
  "reads a POM in the Maven %s model namespace when it is spelled %s",
  (model, namespace) => {
    const report = parse(`<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="${namespace}">
  <modelVersion>${model}</modelVersion>
  <groupId>g</groupId><artifactId>a</artifactId><version>1</version>
  <dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId><version>2</version></dependency></dependencies>
</project>
`);
    expect(report.format).toBe("maven-pom");
    expect(report.coordinates).toEqual({
      group_id: "g",
      artifact_id: "a",
      version: "1",
      packaging: null,
    });
    expect(report.dependencies).toEqual([
      expect.objectContaining({
        group_id: "x",
        artifact_id: "y",
        version: "2",
        origin: "dependencies",
      }),
    ]);
    expect(report.unresolved).toEqual([]);
    expect(
      report.limitations.some((limitation) =>
        limitation.startsWith("Maven 4 can infer omitted parent coordinates"),
      ),
    ).toBe(model === "4.1.0");
  },
);

it.each([
  { namespace: "4.1.0", modelVersion: "4.1.0", bom_import: true },
  { namespace: "4.1.0", modelVersion: null, bom_import: true },
  { namespace: "4.0.0", modelVersion: "4.1.0", bom_import: true },
  { namespace: "4.0.0", modelVersion: "4.0.0", bom_import: false },
  { namespace: "4.1.0", modelVersion: "4.0.0", bom_import: false },
])(
  "imports a managed bom type only from a 4.1.0 model: namespace $namespace, modelVersion $modelVersion",
  ({ namespace, modelVersion, bom_import }) => {
    const report =
      parse(`<project xmlns="http://maven.apache.org/POM/${namespace}">
  ${modelVersion === null ? "" : `<modelVersion>${modelVersion}</modelVersion>`}
  <artifactId>demo</artifactId>
  <dependencyManagement><dependencies>
    <dependency><groupId>com.example</groupId><artifactId>platform</artifactId><version>3</version><type>bom</type></dependency>
  </dependencies></dependencyManagement>
  <dependencies>
    <dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>3</version><type>bom</type></dependency>
  </dependencies>
</project>`);
    expect(report.dependency_management).toEqual([
      expect.objectContaining({ type: "bom", scope: null, bom_import }),
    ]);
    expect(report.dependencies).toEqual([
      expect.objectContaining({ type: "bom", bom_import: false }),
    ]);
  },
);

it("refuses a Maven POM model namespace that this reader does not cover", () => {
  const source = `<project xmlns="http://maven.apache.org/POM/4.2.0">
  <modelVersion>4.2.0</modelVersion>
  <artifactId>demo</artifactId>
</project>`;
  expectFailure(source, "unsupported");
  expect(() => parse(source)).toThrow(
    /model namespace this reader does not support; it reads the 4\.0\.0 and 4\.1\.0 POM models/u,
  );
});

it.each([
  "http://maven.apache.org/POM/4.0.0",
  "http://maven.apache.org/POM/4.1.0",
  "https://maven.apache.org/POM/4.0.0",
])(
  "refuses a POM in the Maven model namespace %s that declares another modelVersion",
  (namespace) => {
    const source = `<project xmlns="${namespace}">
  <modelVersion>4.2.0</modelVersion>
  <artifactId>demo</artifactId>
</project>`;
    expectFailure(source, "unsupported");
    expect(() => parse(source)).toThrow(
      /declares a modelVersion this reader does not support; it reads the 4\.0\.0 and 4\.1\.0 POM models/u,
    );
  },
);

it("reads a namespace-free POM that declares another modelVersion with the 4.0.0 rules", () => {
  const report = parse(`<project>
  <modelVersion>4.2.0</modelVersion>
  <artifactId>demo</artifactId>
  <dependencyManagement><dependencies>
    <dependency><groupId>com.example</groupId><artifactId>platform</artifactId><version>3</version><type>bom</type></dependency>
  </dependencies></dependencyManagement>
</project>`);
  expect(report.coordinates.artifact_id).toBe("demo");
  expect(report.dependency_management).toEqual([
    expect.objectContaining({ type: "bom", bom_import: false }),
  ]);
  expect(
    report.limitations.some((limitation) =>
      limitation.startsWith("Maven 4 can infer"),
    ),
  ).toBe(false);
});

const pomDependencyBlock = (
  indent: string,
  artifactId: string,
  version: string,
) =>
  `${indent}<dependencies>
${indent}  <dependency>
${indent}    <groupId>com.example</groupId>
${indent}    <artifactId>${artifactId}</artifactId>
${indent}    <version>${version}</version>
${indent}  </dependency>
${indent}</dependencies>`;

it("refuses a POM with two top-level dependencies blocks", () => {
  expectFailure(
    `<project>
  <artifactId>demo</artifactId>
${pomDependencyBlock("  ", "first", "1.0.0")}
${pomDependencyBlock("  ", "second", "2.0.0")}
</project>`,
    "malformed",
  );
});

it("refuses a POM with two dependencies blocks inside dependencyManagement", () => {
  expectFailure(
    `<project>
  <artifactId>demo</artifactId>
  <dependencyManagement>
${pomDependencyBlock("    ", "first", "1.0.0")}
${pomDependencyBlock("    ", "second", "2.0.0")}
  </dependencyManagement>
</project>`,
    "malformed",
  );
});

it("refuses a POM dependency with two version children", () => {
  expectFailure(
    `<project>
  <artifactId>demo</artifactId>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>lib</artifactId>
      <version>1.0.0</version>
      <version>2.0.0</version>
    </dependency>
  </dependencies>
</project>`,
    "malformed",
  );
});

it("refuses a POM with two modelVersion children", () => {
  expectFailure(
    `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <modelVersion>4.1.0</modelVersion>
  <artifactId>demo</artifactId>
</project>`,
    "malformed",
  );
});

it("refuses malformed Gradle JSON", () => {
  expectFailure("{", "malformed");
});

it("keeps malformed Gradle JSON source out of the failure message", () => {
  const bytes = Buffer.from('{\n "url": //user:secret@repo.example/x}', "utf8");
  const { message } = expectFailure(
    bytes,
    "malformed",
    "/artifacts/demo.module",
  );
  expect(message).not.toContain("user:secret");
  expect(message).not.toContain("repo.example");
  expect(message).not.toContain('"url"');
});

it("refuses unreadable Gradle version, available-at and artifact selector values", () => {
  const module = (variant: Record<string, unknown>) =>
    JSON.stringify({
      formatVersion: "1.1",
      component: { group: "com.example", module: "demo", version: "1.0.0" },
      variants: [{ name: "runtime", ...variant }],
    });
  const dependency = (version: unknown) =>
    module({
      dependencies: [{ group: "com.example", module: "lib", version }],
    });
  expectFailure(dependency(42), "malformed");
  expectFailure(dependency(null), "malformed");
  expectFailure(dependency({ requires: 42 }), "malformed");
  expectFailure(dependency({ strictly: ["1.0"] }), "malformed");
  expectFailure(module({ "available-at": "demo-jvm" }), "malformed");
  expectFailure(module({ "available-at": [] }), "malformed");
  const selected = (thirdPartyCompatibility: unknown) =>
    module({
      dependencies: [
        { group: "com.example", module: "lib", thirdPartyCompatibility },
      ],
    });
  expectFailure(selected("linux-x86_64"), "malformed");
  expectFailure(selected({ artifactSelector: [] }), "malformed");
  expectFailure(selected({ artifactSelector: "lib" }), "malformed");
  expectFailure(
    selected({ artifactSelector: { name: "lib", type: "jar", classifier: 1 } }),
    "malformed",
  );
  expectFailure(
    selected({ artifactSelector: { name: "lib", type: [] } }),
    "malformed",
  );
});

it("refuses Gradle metadata with a repeated field instead of keeping the last", () => {
  const source = `{"formatVersion":"1.1","component":{"group":"com.example","module":"demo","version":"1.0.0"},"variants":[{"name":"runtime","dependencies":[{"group":"com.example","module":"lib","version":{"requires":"1.0"}}],"dependencies":[]}]}`;
  expectFailure(source, "malformed");
  const root = `{"formatVersion":"1.1","formatVersion":"1.1","component":{"group":"com.example","module":"demo","version":"1.0.0"},"variants":[]}`;
  expectFailure(root, "malformed");
});

it("keeps a repeated Gradle field name out of the failure message", () => {
  const source = `{"formatVersion":"1.1","https://user:secret@repo.example/x":1,"https://user:secret@repo.example/x":2,"component":{"group":"com.example","module":"demo","version":"1.0.0"},"variants":[]}`;
  const bytes = Buffer.from(source, "utf8");
  const { message } = expectFailure(
    bytes,
    "malformed",
    "/artifacts/demo.module",
  );
  expect(message).not.toContain("user:secret");
  expect(message).not.toContain("repo.example");
});

it("refuses JSON that is not Gradle module metadata", () => {
  expectFailure('{"name":"demo"}', "unsupported");
});

it("refuses empty and non-metadata files", () => {
  expectFailure("", "malformed");
  expectFailure("not xml or json", "unsupported");
});

it("does not present a partial repeated-name count as the full required budget", async () => {
  const root = await createTestTempDirectory("rea-gradle-partial-count-");
  const path = join(root, "demo.module");
  await writeFile(
    path,
    JSON.stringify({
      formatVersion: "1.1",
      component: { group: "example", module: "demo", version: "1" },
      variants: ["aaaa", "bbbb"].map((name) => ({
        name,
        dependencies: ["one", "two"].map((module) => ({
          group: "example",
          module,
          version: { requires: "1" },
        })),
      })),
    }),
  );
  const provider = closedAfterTest(new MavenGradleMetadataProvider());
  for (const maximum of [7, 8]) {
    const result = await provider.inspect({
      path,
      max_file_bytes: 4096,
      report_limits: { repeated_variant_name_chars: maximum },
    });
    if (result.ok) throw new Error("Expected a partial count refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected.details?.limit).toMatchObject({
      parameter: "report_limits.repeated_variant_name_chars",
      effective_value: maximum,
    });
    expect(projected.details?.limit).not.toHaveProperty("required_value");
  }
  const admitted = await provider.inspect({
    path,
    max_file_bytes: 4096,
    report_limits: { repeated_variant_name_chars: 16 },
  });
  if (!admitted.ok) throw admitted.error;
});

const repeatedVariantModule = () =>
  JSON.stringify({
    formatVersion: "1.1",
    component: { group: "com.example", module: "demo", version: "1.0.0" },
    variants: [
      {
        name: "v".repeat(1000),
        dependencies: Array.from({ length: 5000 }, (_, index) => ({
          group: "com.example",
          module: `lib${String(index)}`,
          version: { requires: "1.0" },
        })),
      },
    ],
  });

it.each([
  {
    boundary: "rejected_versions",
    source: JSON.stringify({
      formatVersion: "1.1",
      variants: [
        {
          dependencies: [
            {
              group: "g",
              module: "a",
              version: { rejects: Array(32_768).fill("1") },
            },
          ],
          dependencyConstraints: [
            {
              group: "g",
              module: "b",
              version: { rejects: Array(32_769).fill("2") },
            },
          ],
        },
      ],
    }),
    maximum: 65_536,
    required: 65_537,
  },
  {
    boundary: "repeated_variant_name_chars",
    source: repeatedVariantModule(),
    maximum: 4_194_304,
    required: 5_000_000,
  },
  {
    boundary: "variants",
    source: `{"formatVersion":"1.1","variants":[${Array(4_097).fill("{}").join(",")}]}`,
    maximum: 4_096,
    required: 4_097,
  },
] as const)(
  "reports the measured $boundary allowance as its report_limits control",
  async ({ boundary, source, maximum, required }) => {
    const root = await createTestTempDirectory("rea-gradle-report-");
    const path = join(root, "demo.module");
    await writeFile(path, source);
    const provider = closedAfterTest(new MavenGradleMetadataProvider());
    const result = await provider.inspect({
      path,
      max_file_bytes: 1024 * 1024,
    });
    if (result.ok) throw new Error(`Expected a report limit for ${boundary}`);
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reported_limits: { boundary, maximum, required },
        partial_observation: {
          kind: "file-snapshot-hash",
          path,
          bytes: Buffer.byteLength(source),
          sha256: createHash("sha256").update(source).digest("hex"),
        },
        limit: {
          control_kind: "parameter",
          parameter: `report_limits.${boundary}`,
          effective_value: maximum,
          default_value: maximum,
          applies_at: "next_call",
        },
      },
      remediation: {
        action: expect.stringContaining(`report_limits.${boundary}`),
      },
    });
    const raised = await provider.inspect({
      path,
      max_file_bytes: 1024 * 1024,
      report_limits: { [boundary]: required },
    });
    if (!raised.ok) throw raised.error;
  },
);

it("reads POM values written as CDATA and as mixed text and CDATA", () => {
  const report = parse(`<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId><![CDATA[com.example]]></groupId>
  <artifactId>demo</artifactId>
  <version>1.<!-- comment --><![CDATA[2.]]>3</version>
  <properties><revision><![CDATA[1.2.3]]></revision></properties>
</project>`);
  expect(report.coordinates).toMatchObject({
    group_id: "com.example",
    version: "1.2.3",
  });
  expect(report.properties).toContainEqual({
    name: "revision",
    value: "1.2.3",
    value_credentials_redacted: false,
  });
});

it.for([
  `<project name="demo" default="build"><target name="build"/></project>`,
  `<project xmlns="urn:example:other"><artifactId>demo</artifactId></project>`,
])("refuses a non-Maven project document %s as unsupported", (source) => {
  expectFailure(source, "unsupported");
});

const gradleModule = (variant: string) =>
  `{"formatVersion":"1.1","component":{"group":"g","module":"m","version":"1"},"variants":[${variant}]}`;

const richVersions = () => {
  const module = { group: "example", module: "lib" };
  return gradleModule(
    JSON.stringify({
      name: "runtime",
      dependencies: [
        {
          ...module,
          version: {
            requires: "1.+",
            strictly: "[${min},2)",
            prefers: "${pin}",
            rejects: ["${bad}", "${min}", "${bad}"],
          },
        },
      ],
      dependencyConstraints: [{ ...module, version: { rejects: ["${bad}"] } }],
    }),
  );
};

it("keeps Gradle rich version references beyond the displayed selector", () => {
  const report = parse(richVersions());
  expect(report.dependencies).toMatchObject([
    { version: "1.+", version_kind: "dynamic" },
  ]);
  expect(report.dependency_management).toMatchObject([
    { version: null, version_kind: "missing" },
  ]);
  expect(
    report.unresolved.map(({ owner, index, field, kind, reference }) => [
      owner,
      index,
      field,
      kind,
      reference,
    ]),
  ).toEqual([
    ["variant", 0, "version", "property", "${min}"],
    ["variant", 0, "version", "property", "${pin}"],
    ["variant", 0, "version", "property", "${bad}"],
    ["variant", 1, "version", "missing-coordinate", "variant.version"],
    ["variant", 1, "version", "property", "${bad}"],
  ]);
});

it("charges each distinct Gradle rich version reference to the shared quota", () => {
  const bytes = Buffer.from(richVersions());
  const artifact = {
    path: "/artifacts/demo.module",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
  const read = (unresolved_records: number) =>
    parseMavenGradleMetadata(
      bytes,
      artifact,
      mavenGradleReportLimits({ unresolved_records }),
    );
  expect(() => read(4)).toThrow(
    expect.objectContaining({
      failure: expect.objectContaining({
        limit: { name: "unresolved_records", maximum: 4, required: 5 },
      }),
    }),
  );
  expect(read(5).unresolved).toHaveLength(5);
});

it("preserves artifact selector references on Gradle dependency rows", () => {
  const artifactSelector = {
    type: "${archiveType}",
    classifier: "${platform}",
  };
  const row = {
    group: "example",
    module: "lib",
    version: { requires: "1" },
    thirdPartyCompatibility: { artifactSelector },
  };
  const report = parse(
    gradleModule(
      JSON.stringify({
        name: "runtime",
        dependencies: [row],
        dependencyConstraints: [row],
      }),
    ),
  );
  expect(report.dependencies).toMatchObject([artifactSelector]);
  expect(report.dependency_management).toMatchObject([
    { type: null, classifier: null },
  ]);
  expect(report.unresolved).toMatchObject([
    {
      kind: "property",
      field: "type",
      reference: artifactSelector.type,
      owner: "variant",
      index: 0,
    },
    {
      kind: "property",
      field: "classifier",
      reference: artifactSelector.classifier,
      owner: "variant",
      index: 0,
    },
  ]);
});

it.for([
  gradleModule(`{"name":"v","dependencies":{"group":"a"}}`),
  gradleModule(`{"name":"v","dependencyConstraints":"none"}`),
  gradleModule(`{"name":"v","dependencies":[null]}`),
  gradleModule(`null`),
  `{"formatVersion":"1.1","component":{"group":"g","module":"m"},"variants":{}}`,
  gradleModule(
    `{"name":"v","dependencies":[{"group":"a","module":"b","version":{"requires":"1","rejects":"2"}}]}`,
  ),
  gradleModule(
    `{"name":"v","dependencies":[{"group":"a","module":"b","version":{"requires":"1","rejects":[2]}}]}`,
  ),
  gradleModule(
    `{"name":"v","dependencies":[{"group":"a","module":"b","excludes":{"group":"x"}}]}`,
  ),
  gradleModule(
    `{"name":"v","dependencies":[{"group":"a","module":"b","excludes":["x"]}]}`,
  ),
])(
  "refuses Gradle metadata with an unreadable present collection %s",
  (source) => {
    expectFailure(source, "malformed");
  },
);

it("keeps the capabilities that Gradle variants offer and dependencies request", () => {
  const component = { group: "example", module: "lib" };
  const capability = (name: string) => ({ group: "example", name });
  const report = parse(
    gradleModule(
      [
        {
          name: "runtimeElements",
          dependencies: [
            component,
            {
              ...component,
              requestedCapabilities: [capability("lib-test-fixtures")],
            },
            { ...component, requestedCapabilities: [] },
          ],
          dependencyConstraints: [
            { ...component, requestedCapabilities: [capability("ignored")] },
          ],
        },
        {
          name: "testFixturesRuntimeElements",
          capabilities: [
            { ...capability("m-test-fixtures"), version: "1" },
            { ...capability("unversioned"), version: null },
          ],
          "available-at": {
            url: "../../m-jvm/1/m-jvm-1.module",
            group: "example",
            module: "m-jvm",
            version: "1",
          },
        },
      ]
        .map((variant) => JSON.stringify(variant))
        .join(","),
    ),
  );
  expect(report.dependencies).toHaveLength(3);
  expect(report.dependencies[0]).not.toHaveProperty("requested_capabilities");
  expect(report.dependencies[1]).toMatchObject({
    requested_capabilities: [
      { group: "example", name: "lib-test-fixtures", version: null },
    ],
  });
  expect(report.dependencies[2]).toMatchObject({ requested_capabilities: [] });
  expect(report.dependency_management).toHaveLength(1);
  expect(report.dependency_management[0]).not.toHaveProperty(
    "requested_capabilities",
  );
  const [runtime, fixtures] = report.gradle?.variants ?? [];
  expect(runtime).not.toHaveProperty("capabilities");
  expect(fixtures?.capabilities).toEqual([
    { group: "example", name: "m-test-fixtures", version: "1" },
    { group: "example", name: "unversioned", version: null },
  ]);
});

it.each([
  ["an object", { group: "example", name: "fixtures" }],
  ["a non-object entry", ["example:fixtures"]],
  ["a numeric group", [{ group: 1, name: "fixtures" }]],
  ["a null name", [{ group: "example", name: null }]],
  ["a numeric version", [{ group: "example", name: "fixtures", version: 1 }]],
])("refuses Gradle capabilities written as %s", (_shape, capabilities) => {
  expectFailure(
    gradleModule(JSON.stringify({ name: "v", capabilities })),
    "malformed",
  );
  expectFailure(
    gradleModule(
      JSON.stringify({
        name: "v",
        dependencies: [
          { group: "a", module: "b", requestedCapabilities: capabilities },
        ],
      }),
    ),
    "malformed",
  );
});

it("counts offered and requested capabilities against one report allowance", async () => {
  const capability = { group: "example", name: "fixtures" };
  const path = join(
    await createTestTempDirectory("rea-gradle-capabilities-"),
    "demo.module",
  );
  await writeFile(
    path,
    gradleModule(
      JSON.stringify({
        name: "v",
        capabilities: [capability, capability],
        dependencies: [
          { group: "a", module: "b", requestedCapabilities: [capability] },
        ],
        dependencyConstraints: [
          { group: "a", module: "b", requestedCapabilities: [capability] },
        ],
      }),
    ),
  );
  const provider = closedAfterTest(new MavenGradleMetadataProvider());
  const inspect = (capabilities: number) =>
    provider.inspect({
      path,
      max_file_bytes: 4096,
      report_limits: { capabilities },
    });
  const refused = await inspect(2);
  if (refused.ok) throw new Error("Expected a capability count refusal");
  expect(projectAnalysisError(refused.error).details?.limit).toMatchObject({
    parameter: "report_limits.capabilities",
    effective_value: 2,
    default_value: 65_536,
    required_value: 3,
  });
  const admitted = await inspect(3);
  if (!admitted.ok) throw admitted.error;
});

it("reads Gradle version rejects and dependency exclusions", () => {
  const report = parse(
    gradleModule(
      `{"name":"v","dependencies":[{"group":"a","module":"b","version":{"requires":"1","rejects":["2"]},"excludes":[{"group":"x","module":"y"}]},{"group":"a","module":"c","version":{"rejects":["2","1"]}}],"dependencyConstraints":[{"group":"a","module":"d","version":{"rejects":["3"]}}]}`,
    ),
  );
  expect(report.dependencies).toEqual([
    expect.objectContaining({
      exclusions: [{ group_id: "x", artifact_id: "y" }],
      gradle_version: expect.objectContaining({ rejects: ["2"] }),
    }),
    expect.objectContaining({
      version: null,
      gradle_version: expect.objectContaining({
        requires: null,
        rejects: ["2", "1"],
      }),
    }),
  ]);
  expect(report.dependency_management).toMatchObject([
    { version: null, gradle_version: { rejects: ["3"] } },
  ]);
});

it.for([
  [
    "Gradle",
    gradleModule(
      `{"name":"v","dependencies":[${Array(65_537).fill("{}").join(",")}]}`,
    ),
  ],
  [
    "POM",
    `<project><artifactId>demo</artifactId><dependencies>${"<dependency/>".repeat(65_537)}</dependencies></project>`,
  ],
] as const)(
  "refuses %s rows past the report allowance before building them",
  ([, source]) => {
    expect(expectFailure(source, "limit").failure).toMatchObject({
      limit: { name: "dependency_rows", maximum: 65_536, required: 65_537 },
    });
  },
);

it.for([
  [
    "Gradle exclusions",
    gradleModule(
      `{"name":"v","dependencies":[{"group":"a","module":"b","excludes":[${Array(65_537).fill("{}").join(",")}]}]}`,
    ),
    { allowance: "exclusions", limit: 65_536, required: 65_537 },
  ],
  [
    "POM exclusions",
    `<project><artifactId>demo</artifactId><dependencies><dependency><exclusions>${"<exclusion/>".repeat(65_537)}</exclusions></dependency></dependencies></project>`,
    { allowance: "exclusions", limit: 65_536, required: 65_537 },
  ],
] as const)(
  "refuses %s past the report allowance before building them",
  ([, source, expected]) => {
    expect(expectFailure(source, "limit").failure).toMatchObject({
      limit: {
        name: expected.allowance,
        maximum: expected.limit,
        required: expected.required,
      },
    });
  },
);

it("refuses a POM past the XML node allowance before building its tree", () => {
  const source = `<project><artifactId>demo</artifactId><properties>${"<p/>".repeat(1_048_577)}</properties></project>`;
  const bytes = Buffer.from(source, "utf8");
  const dom = vi
    .spyOn(DOMParser.prototype, "parseFromString")
    .mockImplementation(() => {
      throw new Error("DOM construction was attempted before XML admission");
    });
  try {
    expect(() =>
      parseMavenGradleMetadata(bytes, {
        path: "/artifacts/selected",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      }),
    ).toThrow(
      expect.objectContaining({
        _tag: "ParseFailureError",
        failure: expect.objectContaining({
          kind: "limit",
          limit: { name: "xml_nodes", maximum: 1_048_576, required: 1_048_577 },
        }),
      }),
    );
    expect(dom.mock.calls.length).toBe(0);
  } finally {
    dom.mockRestore();
  }
});

it.each([
  ["gradle-module", gradleModuleFixture, "/artifacts/demo.module"],
  ["maven-pom", mavenPomFixture, "/artifacts/pom.xml"],
] as const)(
  "reads %s with a UTF-8 signature and retains the input identity",
  (format, source, path) => {
    const signed = "\ufeff" + source;
    const report = parse(signed, path);
    const original = parse(source, path);
    expect(report).toEqual({
      ...original,
      artifact: {
        path,
        bytes: Buffer.byteLength(signed),
        sha256: createHash("sha256").update(signed, "utf8").digest("hex"),
      },
      coverage: {
        ...original.coverage,
        examined_bytes: Buffer.byteLength(signed),
      },
    });
    expect(report.format).toBe(format);
  },
);

it("still rejects duplicate fields after a Gradle UTF-8 signature", () => {
  expect(() =>
    parse('\ufeff{"formatVersion":"1.1","formatVersion":"1.1"}'),
  ).toThrow(/declares a field more than once/u);
});

it("reports XML element depth from the provider instead of an I/O failure", async () => {
  const root = await createTestTempDirectory("rea-pom-depth-");
  const path = join(root, "pom.xml");
  const nested = XML_ELEMENT_DEPTH_LIMIT;
  await writeFile(
    path,
    `<project>${"<a>".repeat(nested)}x${"</a>".repeat(nested)}</project>`,
  );
  const provider = closedAfterTest(new MavenGradleMetadataProvider());
  const result = await provider.inspect({
    path,
    max_file_bytes: 1024 * 1024,
  });
  if (result.ok) throw new Error("expected the XML depth ceiling");
  expectXmlElementDepthRefusal(result.error);
});

it("distinguishes omitted Gradle coordinates from malformed declarations", () => {
  const metadata = (variant: object, component: object = {}) =>
    JSON.stringify({
      formatVersion: "1.1",
      component,
      variants: [{ name: "api", ...variant }],
    });
  for (const field of ["group", "module", "version"]) {
    for (const value of [42, null, ["lib"], { name: "lib" }]) {
      const invalid = { [field]: value };
      expectFailure(metadata({}, invalid), "malformed");
      expectFailure(metadata({ "available-at": invalid }), "malformed");
      if (field === "version") continue;
      expectFailure(metadata({ dependencies: [invalid] }), "malformed");
      expectFailure(
        metadata({ dependencyConstraints: [invalid] }),
        "malformed",
      );
      expectFailure(
        metadata({ dependencies: [{ excludes: [invalid] }] }),
        "malformed",
      );
    }
  }
  const report = parse(
    metadata({ "available-at": { group: " g ", version: "1" } }),
  );
  expect(report.gradle?.variants[0]?.available_at).toMatchObject({
    group_id: " g ",
    artifact_id: null,
    version: "1",
  });
});

it("rejects malformed decoded Gradle text without restricting unrelated variant attributes", () => {
  const moduleText = (variant: object, gradle: object = {}) =>
    JSON.stringify({
      formatVersion: "1.1",
      createdBy: { gradle },
      variants: [{ name: "api", ...variant }],
    });
  for (const value of [null, 42, false, {}, []]) {
    expectFailure(moduleText({}, { version: value }), "malformed");
    expectFailure(moduleText({ "available-at": { url: value } }), "malformed");
    expectFailure(
      moduleText({
        dependencies: [{ attributes: { "org.gradle.category": value } }],
      }),
      "malformed",
    );
    for (const key of ["org.gradle.category", "org.gradle.usage"])
      expectFailure(moduleText({ attributes: { [key]: value } }), "malformed");
  }
  const result = parse(
    moduleText(
      {
        attributes: {
          "org.gradle.jvm.version": 17,
          "org.gradle.usage": "java-api",
        },
      },
      { version: "8.8" },
    ),
  );
  expect(result.gradle?.created_by_gradle).toBe("8.8");
  expect(result.gradle?.variants[0]?.usage).toBe("java-api");
});
