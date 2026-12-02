import { ParseFailureError } from "../domain/parseFailure.js";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SaxesParser } from "saxes";
import { DOMParser } from "@xmldom/xmldom";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { mavenGradleMetadataSchema } from "../domain/java/mavenGradleMetadata.js";
import {
  gradleModuleFixture,
  mavenPomFixture,
} from "./MavenGradleMetadata.fixture.js";
import { MavenGradleMetadataProvider } from "./MavenGradleMetadataProvider.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  XML_ELEMENT_DEPTH_ALLOWANCE,
  XML_ELEMENT_DEPTH_LIMIT,
} from "../domain/xmlDocument.js";
import { parseMavenGradleMetadata } from "./MavenGradleMetadataParser.js";

const parse = (source: string, path = "/artifacts/pom.xml") => {
  const bytes = Buffer.from(source, "utf8");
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
  kind: "malformed" | "unsupported",
) => {
  const bytes =
    typeof source === "string" ? Buffer.from(source, "utf8") : source;
  try {
    parseMavenGradleMetadata(bytes, {
      path: "/artifacts/selected",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
  } catch (cause) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    expect(cause.failure.kind).toBe(kind);
    return;
  }
  throw new Error(`Expected metadata to be ${kind}`);
};

const parseBytes = (bytes: Uint8Array, path = "/artifacts/pom.xml") => {
  const report = parseMavenGradleMetadata(bytes, {
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  });
  return mavenGradleMetadataSchema.parse(report);
};

const expectDetail = (
  bytes: Uint8Array,
  kind: "malformed" | "unsupported",
  detail: RegExp,
) => {
  try {
    parseBytes(bytes);
  } catch (cause) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    expect(cause.failure.kind).toBe(kind);
    expect(cause.failure.detail).toMatch(detail);
    return cause;
  }
  throw new Error(`Expected metadata to be ${kind}`);
};

/** Maven's MNG-2254 Latin-1 sample, bytes C4 D6 DC E4 F6 FC DF. */
const LATIN1_SAMPLE = "ÄÖÜäöüß";
/** The non-ASCII text in Maven's UTF-8 twin of that fixture. */
const UTF8_SAMPLE = "ßıΣЯא€";

const projectBody = (chars: string, artifactId: string): string =>
  `  <groupId>org.apache.maven.its.mng2254</groupId>
  <artifactId>${artifactId}</artifactId>
  <version>0.1-SNAPSHOT</version>
  <properties><chars>${chars}</chars></properties>`;

const declaredPom = (
  encoding: string,
  body: string,
  codec: "utf8" | "latin1",
): Buffer =>
  Buffer.from(
    `<?xml version="1.0" encoding="${encoding}"?>\n<project>\n${body}\n</project>\n`,
    codec,
  );

const withByte = (encoding: string, byte: number): Buffer =>
  Buffer.concat([
    Buffer.from(
      `<?xml version="1.0" encoding="${encoding}"?>\n<project>\n  <artifactId>demo</artifactId>\n  <properties><chars>`,
    ),
    Buffer.from([byte]),
    Buffer.from("</chars></properties>\n</project>\n"),
  ]);

const utf16Pom = (xml: string, endian: "le" | "be", bom: boolean): Buffer => {
  const little = Buffer.from(xml, "utf16le");
  const encoded =
    endian === "le"
      ? little
      : Buffer.from(little.map((byte, index) => little[index ^ 1]!));
  if (!bom) return encoded;
  return Buffer.concat([
    Buffer.from(endian === "le" ? [0xff, 0xfe] : [0xfe, 0xff]),
    encoded,
  ]);
};

const expectCoordinates = (
  bytes: Uint8Array,
  artifactId: string,
  chars: string,
) => {
  const report = parseBytes(bytes);
  expect(report.format).toBe("maven-pom");
  expect(report.coordinates).toEqual({
    group_id: "org.apache.maven.its.mng2254",
    artifact_id: artifactId,
    version: "0.1-SNAPSHOT",
    packaging: null,
  });
  expect(report.properties).toEqual([
    { name: "chars", value: chars, value_credentials_redacted: false },
  ]);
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
])("refuses XML that is not a Maven project: %s", (source) => {
  expectFailure(source, "unsupported");
});

it.each(["4.0.0", "4.1.0"])(
  "reads a POM in the Maven %s model namespace",
  (model) => {
    const report = parse(`<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/${model}">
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

it.each(["4.0.0", "4.1.0"])(
  "refuses a POM in the Maven %s model namespace that declares another modelVersion",
  (namespace) => {
    const source = `<project xmlns="http://maven.apache.org/POM/${namespace}">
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

it("refuses a POM with two top-level dependencies blocks", () => {
  expectFailure(
    `<project>
  <artifactId>demo</artifactId>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>first</artifactId>
      <version>1.0.0</version>
    </dependency>
  </dependencies>
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>second</artifactId>
      <version>2.0.0</version>
    </dependency>
  </dependencies>
</project>`,
    "malformed",
  );
});

it("refuses a POM with two dependencies blocks inside dependencyManagement", () => {
  expectFailure(
    `<project>
  <artifactId>demo</artifactId>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>com.example</groupId>
        <artifactId>first</artifactId>
        <version>1.0.0</version>
      </dependency>
    </dependencies>
    <dependencies>
      <dependency>
        <groupId>com.example</groupId>
        <artifactId>second</artifactId>
        <version>2.0.0</version>
      </dependency>
    </dependencies>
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
  let failure: unknown;
  try {
    parseMavenGradleMetadata(bytes, {
      path: "/artifacts/demo.module",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
  } catch (cause) {
    failure = cause;
  }
  expect(failure).toBeInstanceOf(ParseFailureError);
  expect(failure).toMatchObject({ failure: { kind: "malformed" } });
  const { message } = failure as ParseFailureError;
  expect(message).not.toContain("user:secret");
  expect(message).not.toContain("repo.example");
  expect(message).not.toContain('"url"');
});

it("refuses unreadable Gradle version and available-at values", () => {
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
  let failure: unknown;
  try {
    parseMavenGradleMetadata(bytes, {
      path: "/artifacts/demo.module",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
  } catch (cause) {
    failure = cause;
  }
  expect(failure).toBeInstanceOf(ParseFailureError);
  expect(failure).toMatchObject({ failure: { kind: "malformed" } });
  const { message } = failure as ParseFailureError;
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

// A 1,000-character variant name on 5,000 dependency rows repeats 5,000,000
// characters, past the fixed allowance, from about 300 KB of input.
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
    const provider = new MavenGradleMetadataProvider();
    try {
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
      // The same document is reported once the caller raises the control.
      const raised = await provider.inspect({
        path,
        max_file_bytes: 1024 * 1024,
        report_limits: { [boundary]: required },
      });
      if (!raised.ok) throw raised.error;
    } finally {
      await provider.close();
    }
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

it("reads Gradle version rejects and dependency exclusions", () => {
  const report = parse(
    gradleModule(
      `{"name":"v","dependencies":[{"group":"a","module":"b","version":{"requires":"1","rejects":["2"]},"excludes":[{"group":"x","module":"y"}]}]}`,
    ),
  );
  expect(report.dependencies).toEqual([
    expect.objectContaining({
      exclusions: [{ group_id: "x", artifact_id: "y" }],
      gradle_version: expect.objectContaining({ rejects: ["2"] }),
    }),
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
    const bytes = Buffer.from(source, "utf8");
    let failure: unknown;
    try {
      parseMavenGradleMetadata(bytes, {
        path: "/artifacts/selected",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      });
    } catch (cause) {
      failure = cause;
    }
    expect(failure).toBeInstanceOf(ParseFailureError);
    expect(failure).toMatchObject({
      failure: {
        kind: "limit",
        limit: { name: "dependency_rows", maximum: 65_536, required: 65_537 },
      },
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
    const bytes = Buffer.from(source, "utf8");
    let failure: unknown;
    try {
      parseMavenGradleMetadata(bytes, {
        path: "/artifacts/selected",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      });
    } catch (cause) {
      failure = cause;
    }
    expect(failure).toBeInstanceOf(ParseFailureError);
    expect(failure).toMatchObject({
      failure: {
        kind: "limit",
        limit: {
          name: expected.allowance,
          maximum: expected.limit,
          required: expected.required,
        },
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
  const provider = new MavenGradleMetadataProvider();
  try {
    const result = await provider.inspect({
      path,
      max_file_bytes: 1024 * 1024,
    });
    if (result.ok) throw new Error("expected the XML depth ceiling");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reported_limits: {
          boundary: "xml-element-depth",
          maximum: XML_ELEMENT_DEPTH_LIMIT,
          required: XML_ELEMENT_DEPTH_LIMIT + 1,
        },
        refusal: {
          kind: "fixed_ceiling",
          allowance: XML_ELEMENT_DEPTH_ALLOWANCE.name,
          allowance_kind: "parser",
          limit: XML_ELEMENT_DEPTH_LIMIT,
          unit: "levels",
        },
      },
      remediation: {
        action: expect.stringContaining("no runtime override"),
      },
    });
  } finally {
    await provider.close();
  }
});

it.each(["ISO-8859-1", "latin1"])(
  "reads a POM declared as %s, including Maven's Latin-1 sample",
  (encoding) => {
    expectCoordinates(
      declaredPom(encoding, projectBody(LATIN1_SAMPLE, "latin-1"), "latin1"),
      "latin-1",
      LATIN1_SAMPLE,
    );
  },
);

it("reads a single-quoted ISO-8859-1 declaration", () => {
  const bytes = Buffer.from(
    `<?xml version='1.0' encoding='ISO-8859-1'?>\n<project>\n${projectBody(LATIN1_SAMPLE, "latin-1")}\n</project>\n`,
    "latin1",
  );
  expectCoordinates(bytes, "latin-1", LATIN1_SAMPLE);
});

it("keeps an ISO-8859-1 byte in 0x80-0x9F as that code point", () => {
  expect(parseBytes(withByte("ISO-8859-1", 0x80)).properties).toEqual([
    { name: "chars", value: "\u0080", value_credentials_redacted: false },
  ]);
});

it("reads a windows-1252 POM byte 0x80 as the euro sign", () => {
  expect(parseBytes(withByte("windows-1252", 0x80)).properties).toEqual([
    { name: "chars", value: "€", value_credentials_redacted: false },
  ]);
});

it("reads Maven's UTF-8 sample when the POM declares UTF-8", () => {
  expectCoordinates(
    declaredPom("UTF-8", projectBody(UTF8_SAMPLE, "utf-8"), "utf8"),
    "utf-8",
    UTF8_SAMPLE,
  );
});

it("reads Maven's UTF-8 sample when the POM declares no encoding", () => {
  const bytes = Buffer.from(
    `<project>\n${projectBody(UTF8_SAMPLE, "utf-8")}\n</project>\n`,
    "utf8",
  );
  expectCoordinates(bytes, "utf-8", UTF8_SAMPLE);
});

it("reads a UTF-8 POM that begins with a byte order mark", () => {
  const body = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<project>\n${projectBody("demo", "utf-8")}\n</project>\n`,
  );
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]);
  expectCoordinates(bytes, "utf-8", "demo");
});

it.each(["le", "be"] as const)(
  "reads a BOM-marked UTF-16%s POM declared as UTF-16",
  (endian) => {
    const xml = `<?xml version="1.0" encoding="UTF-16"?>\n<project>\n${projectBody("Ä", "utf-16")}\n</project>\n`;
    expectCoordinates(utf16Pom(xml, endian, true), "utf-16", "Ä");
  },
);

it("reads a BOM-marked UTF-16 POM that does not declare an encoding", () => {
  const xml = `<project>\n${projectBody("Ä", "utf-16")}\n</project>\n`;
  expectCoordinates(utf16Pom(xml, "le", true), "utf-16", "Ä");
});

it.each(["le", "be"] as const)(
  "reads a UTF-16%s POM from the <?xml byte pattern when it declares UTF-16",
  (endian) => {
    const xml = `<?xml version="1.0" encoding="UTF-16"?>\n<project>\n${projectBody("Ä", "utf-16")}\n</project>\n`;
    expectCoordinates(utf16Pom(xml, endian, false), "utf-16", "Ä");
  },
);

it("rejects a UTF-8 byte order mark that contradicts the declared encoding", () => {
  const latin1 = declaredPom(
    "ISO-8859-1",
    projectBody(LATIN1_SAMPLE, "latin-1"),
    "latin1",
  );
  expectDetail(
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), latin1]),
    "malformed",
    /encoding declaration ISO-8859-1 disagrees with its bytes/u,
  );
});

it("rejects a single-byte POM that declares UTF-16", () => {
  expectDetail(
    declaredPom("UTF-16", projectBody("x", "demo"), "utf8"),
    "malformed",
    /encoding declaration UTF-16 disagrees with its bytes/u,
  );
});

it("rejects a UTF-16 BOM whose declaration names UTF-8", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<project>\n${projectBody("x", "demo")}\n</project>\n`;
  expectDetail(
    utf16Pom(xml, "le", true),
    "malformed",
    /encoding declaration UTF-8 disagrees with its bytes/u,
  );
});

it("names the declared encoding when the POM bytes are illegal in it", () => {
  expectDetail(
    withByte("Shift_JIS", 0x80),
    "malformed",
    /^Selected file is not valid Shift_JIS\.$/u,
  );
});

it("refuses a POM encoding this reader cannot decode", () => {
  const failure = expectDetail(
    declaredPom("CP1047", projectBody("x", "demo"), "utf8"),
    "unsupported",
    /declares XML encoding CP1047, which this reader cannot decode/u,
  );
  expect(failure.failure).toMatchObject({ undecodedContent: true });
});

it("still requires UTF-8 when a POM does not name an encoding", () => {
  const bytes = Buffer.from(
    `<project>\n${projectBody(LATIN1_SAMPLE, "latin-1")}\n</project>\n`,
    "latin1",
  );
  expectDetail(bytes, "malformed", /^Selected file is not valid UTF-8\.$/u);
});

it("still requires UTF-8 for Gradle module metadata", () => {
  const bytes = Buffer.concat([
    Buffer.from('{"formatVersion":"1.1"}'),
    Buffer.from([0xc4]),
  ]);
  expectDetail(bytes, "malformed", /^Selected file is not valid UTF-8\.$/u);
});

it("still requires UTF-8 when a POM declares UTF-8", () => {
  expectDetail(
    withByte("UTF-8", 0xff),
    "malformed",
    /^Selected file is not valid UTF-8\.$/u,
  );
});
