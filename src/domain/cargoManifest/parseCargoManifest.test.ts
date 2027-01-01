import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import {
  expectResultError,
  expectResultValue,
} from "../../../tests/support/expectResultValue.js";
import type { CargoManifest } from "./cargoManifest.js";
import { parseCargoManifest } from "./parseCargoManifest.js";
import {
  AnalysisResourceConstraintError,
  AnalysisTargetFailureError,
} from "../analysisErrorCore.js";
import {
  CARGO_MANIFEST_BUDGETS,
  CARGO_MANIFEST_FACT_BYTES,
} from "./cargoManifest.js";

const artifact: CargoManifest["artifact"] = {
  path: "/fixtures/Cargo.toml",
  sha256: "a".repeat(64),
  bytes: 128,
};

const parse = (toml: string) => parseCargoManifest(parseToml(toml), artifact);

const read = (toml: string): CargoManifest => expectResultValue(parse(toml));

const readDemo = (body: string): CargoManifest =>
  read(`[package]\nname = "demo"\n${body}`);

const keyedByPointer = ({ dependencies }: CargoManifest) =>
  new Map(
    dependencies.map((dependency) => [dependency.source_pointer, dependency]),
  );

const FACT_BYTES = 4096;
const LONG = "x".repeat(FACT_BYTES / 2);

const expectFactRefusal = (document: unknown, maxFactBytes?: number): void => {
  const effectiveValue = maxFactBytes ?? CARGO_MANIFEST_FACT_BYTES;
  const error = expectResultError(
    parseCargoManifest(document, artifact, maxFactBytes),
  );
  expect(error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(error).toMatchObject({
    resource: "memory",
    reportedLimits: { max_fact_bytes: effectiveValue },
  });
  expect(error).toHaveProperty("limit", {
    control_kind: "parameter",
    parameter: "max_fact_bytes",
    effective_value: effectiveValue,
    unit: "bytes",
    minimum: 1,
    maximum: CARGO_MANIFEST_BUDGETS.max_fact_bytes.maximum,
    default_value: CARGO_MANIFEST_FACT_BYTES,
    applies_at: "next_call",
  });
  expect(
    (error as AnalysisResourceConstraintError).fixedAllowance,
  ).toBeUndefined();
};

describe("parseCargoManifest dependencies", () => {
  it("inventories a single package's dependencies without resolving them", () => {
    const value = readDemo(`version = "0.1.0"
edition = "2021"
rust-version = "1.74"

[dependencies]
serde = { version = "1.0", features = ["derive"], default-features = false }
anyhow = "1"
local = { path = "../local" }
tool = { git = "https://example.test/tool", tag = "v1" }
`);
    expect(value.format).toBe("cargo-toml");
    expect(value.packages).toMatchObject([
      {
        name: "demo",
        version: "0.1.0",
        edition: "2021",
        rust_version: "1.74",
        is_workspace_root: false,
      },
    ]);
    const byPointer = keyedByPointer(value);
    expect(byPointer.get("/dependencies/serde")).toMatchObject({
      name: "serde",
      requirement: "1.0",
      source: "registry",
      optional: false,
      default_features: false,
      features: ["derive"],
    });
    expect(byPointer.get("/dependencies/anyhow")).toMatchObject({
      name: "anyhow",
      requirement: "1",
      source: "registry",
      default_features: true,
    });
    expect(byPointer.get("/dependencies/local")).toMatchObject({
      source: "path",
      source_detail: "../local",
      requirement: null,
    });
    expect(byPointer.get("/dependencies/tool")).toMatchObject({
      source: "git",
      source_detail: "https://example.test/tool tag=v1",
    });
    expect(value.summary).toMatchObject({
      packages: 1,
      dependencies: 4,
      git_dependencies: 1,
      path_dependencies: 1,
      diagnostics: 0,
    });
    expect(value.source_coverage).toMatchObject({
      lockfile: "not-read",
      resolution: "not-attempted",
      build_scripts: "not-executed",
    });
  });
});

describe("parseCargoManifest virtual workspaces", () => {
  it.each([
    "dev-dependencies",
    "dev_dependencies",
    "build-dependencies",
    "build_dependencies",
    "lib",
    "badges",
    "lints",
    "hints",
  ])("diagnoses [%s] even when the table is empty", (name) => {
    const report = read(`[workspace]\n[${name}]`);
    expect(report.diagnostics).toMatchObject([
      { code: "invalid-manifest-form", source_pointer: `/${name}` },
    ]);
  });

  it.each(["bin", "example", "test", "bench"])(
    "reports one diagnostic for multiple [[%s]] targets",
    (name) => {
      const report = read(`[workspace]
[[${name}]]
name = "one"
[[${name}]]
name = "two"`);
      expect(report.diagnostics).toMatchObject([
        {
          code: "invalid-manifest-form",
          source_pointer: `/${name}`,
          message: expect.stringContaining(`[[${name}]]`),
        },
      ]);
      expect(report.source_coverage.status).toBe("partial");
    },
  );

  it.each(["bin", "example", "test", "bench"])(
    "flags a single [%s] table and suggests the array form in a package",
    (name) => {
      const report = read(`[workspace.dependencies]
serde = "1"
[${name}]
name = "demo"`);
      expect(report.diagnostics).toMatchObject([
        {
          code: "invalid-manifest-form",
          source_pointer: `/${name}`,
          message: expect.stringContaining(`[[${name}]]`),
        },
      ]);
      expect(report.summary.workspace_dependencies).toBe(1);
      expect(report.source_coverage.status).toBe("partial");
    },
  );

  it.each([
    "lib",
    "badges",
    "lints",
    "hints",
    "bin",
    "example",
    "test",
    "bench",
  ])("reports a scalar %s instead of treating it as absent", (name) => {
    const report = read(`${name} = 1\n[workspace.dependencies]\nserde = "1"`);
    expect(report.diagnostics).toMatchObject([
      { code: "invalid-manifest-form", source_pointer: `/${name}` },
    ]);
    expect(report.summary.workspace_dependencies).toBe(1);
    expect(report.source_coverage.status).toBe("partial");
  });

  it("keeps the existing diagnostics for malformed inventoried tables", () => {
    const report = read(
      "dependencies = 42\ntarget = false\nfeatures = []\n[workspace]",
    );
    expect(report.diagnostics).toMatchObject([
      { code: "invalid-dependency-table", source_pointer: "/dependencies" },
      { code: "invalid-dependency-table", source_pointer: "/target" },
      { code: "invalid-feature-table", source_pointer: "/features" },
    ]);
  });

  it("allows shared dependencies and lints without a root package", () => {
    const report = read(`[workspace.dependencies]
serde = "1"
[workspace.lints.rust]
unsafe_code = "forbid"`);
    expect(report.summary.workspace_dependencies).toBe(1);
    expect(report.diagnostics).toEqual([]);
    expect(report.source_coverage.status).toBe("complete-within-scope");
  });

  it.each(["package", "project"])("accepts a root [%s]", (key) => {
    const report = read(`[workspace]
[${key}]
name = "demo"
edition = "2021"
[features]
default = []
[target.'cfg(unix)'.dependencies]
libc = "0.2"
[lints.rust]
unsafe_code = "forbid"
[[bin]]
name = "demo"`);
    expect(report.summary.target_dependencies).toBe(1);
    expect(report.diagnostics).toEqual([]);
  });

  it("charges virtual workspace diagnostics to the fact budget", () => {
    expectFactRefusal({ workspace: {}, features: {} }, 1);
    expectFactRefusal({ workspace: {}, bin: [{}] }, 1);
  });
});

describe("parseCargoManifest workspace and target declarations", () => {
  it("keeps workspace inheritance distinct from a resolved dependency", () => {
    const value = read(`
[workspace]
members = ["crates/*"]
resolver = "2"

[workspace.dependencies]
serde = "1.0"

[package]
name = "member"
version = "0.2.0"

[dependencies]
serde = { workspace = true, features = ["derive"] }
`);
    expect(value.workspace).toEqual({
      members: ["crates/*"],
      excludes: [],
      resolver: "2",
    });
    expect(value.summary).toMatchObject({
      workspace_dependencies: 1,
      inherited_dependencies: 1,
    });
    const inherited = value.dependencies.find(
      (dependency) => dependency.source_pointer === "/dependencies/serde",
    );
    expect(inherited).toMatchObject({
      source: "workspace",
      requirement: null,
      features: ["derive"],
    });
    expect(value.diagnostics).toEqual([]);
  });

  it("retains target-specific tables", () => {
    const value = readDemo(`
[target.'cfg(windows)'.dependencies]
winapi = { version = "0.3", optional = true }
`);
    expect(value.summary.target_dependencies).toBe(1);
    expect(value.dependencies[0]).toMatchObject({
      name: "winapi",
      target: "cfg(windows)",
      optional: true,
      source_pointer: "/target/cfg(windows)/dependencies/winapi",
    });
  });

  it.each(["dev-dependencies", "dev_dependencies"])(
    "diagnoses optional development dependencies in [%s] only",
    (name) => {
      const value = readDemo(`edition = "2021"
[dependencies]
extras = { version = "1", optional = true }
[build-dependencies]
generator = { version = "1", optional = true }
[${name}]
driver = { version = "1", optional = false }
helper = { version = "1", optional = true }
`);
      const pointer = `/${name}/helper`;
      expect(value.diagnostics).toMatchObject([
        {
          code: "invalid-dependency-declaration",
          source_pointer: pointer,
          message: expect.stringContaining("optional = true"),
        },
      ]);
      expect(keyedByPointer(value).get(pointer)).toMatchObject({
        requirement: "1",
        optional: true,
      });
      expect(value.source_coverage.status).toBe("partial");
    },
  );
});

describe("Cargo dependency inheritance", () => {
  it("only inherits a dependency at the package level", () => {
    const value = readDemo(`
[workspace.dependencies]
serde = { workspace = true, version = "1" }
missing = { workspace = true }
[dependencies]
serde = { workspace = true }
`);
    const byPointer = keyedByPointer(value);
    expect(byPointer.get("/workspace/dependencies/serde")).toMatchObject({
      source: "registry",
      requirement: "1",
    });
    expect(byPointer.get("/dependencies/serde")).toMatchObject({
      source: "workspace",
    });
    expect(value.summary.inherited_dependencies).toBe(1);
    expect(value.diagnostics).toMatchObject([
      {
        code: "invalid-dependency-declaration",
        source_pointer: "/workspace/dependencies/missing",
      },
    ]);
    expect(value.source_coverage.status).toBe("partial");
  });

  it.each(["true", "false", '"true"', "1"])(
    "keeps workspace sources and their diagnostics independent of workspace = %s",
    (marker) => {
      const value = readDemo(`
[workspace.dependencies]
local = { workspace = ${marker}, path = "local" }
remote = { workspace = ${marker}, git = "https://example.test/remote", branch = "stable" }
broken = { workspace = ${marker}, version = "2", rev = "head" }
[target.'cfg(unix)'.build-dependencies]
remote.workspace = true
`);
      const byPointer = keyedByPointer(value);
      expect(byPointer.get("/workspace/dependencies/local")).toMatchObject({
        source: "path",
        source_detail: "local",
      });
      expect(byPointer.get("/workspace/dependencies/remote")).toMatchObject({
        source: "git",
        source_detail: "https://example.test/remote branch=stable",
      });
      expect(
        byPointer.get("/target/cfg(unix)/build-dependencies/remote"),
      ).toMatchObject({
        source: "workspace",
        declared_by: "package",
        target: "cfg(unix)",
      });
      expect(value.summary).toMatchObject({
        workspace_dependencies: 3,
        inherited_dependencies: 1,
        path_dependencies: 1,
        git_dependencies: 1,
      });
      expect(value.diagnostics).toMatchObject([
        {
          code: "invalid-dependency-declaration",
          source_pointer: "/workspace/dependencies/broken",
          message: expect.stringContaining("rev without git"),
        },
      ]);
    },
  );
  it("diagnoses an optional workspace dependency but lets a member opt in", () => {
    const value = readDemo(`
[workspace.dependencies]
serde = { version = "1", optional = true }
regex = { version = "1", optional = false }
[dependencies]
serde = { workspace = true, optional = true }
`);
    expect(value.diagnostics).toMatchObject([
      {
        code: "invalid-dependency-declaration",
        source_pointer: "/workspace/dependencies/serde",
        message: expect.stringContaining(
          "optional = true in [workspace.dependencies]",
        ),
      },
    ]);
    const byPointer = keyedByPointer(value);
    for (const pointer of [
      "/dependencies/serde",
      "/workspace/dependencies/serde",
    ])
      expect(byPointer.get(pointer)).toMatchObject({ optional: true });
    expect(value.source_coverage.status).toBe("partial");
  });
});

describe("Cargo path requirements and aliases", () => {
  it("keeps a path dependency whose version is malformed", () => {
    const value = readDemo(`
[dependencies]
adapter = { path = "../adapter", version = 2 }
`);
    expect(value.dependencies).toMatchObject([
      { source: "path", source_detail: "../adapter", requirement: null },
    ]);
    expect(value.diagnostics).toMatchObject([
      {
        source_pointer: "/dependencies/adapter",
        message: expect.stringContaining("version is not a string"),
      },
    ]);
    expect(value.source_coverage.status).toBe("partial");
  });

  it("does not apply the development rule to a shadowed legacy table", () => {
    const value = readDemo(`edition = "2021"
[dev_dependencies]
helper = { version = "1", optional = true }
[dev-dependencies]
driver = "1"
`);
    expect(value.diagnostics).toEqual([]);
    expect(value.dependencies).toHaveLength(2);
  });

  it("keeps a renamed dependency's manifest key apart from its package name", () => {
    const value = readDemo(`
[target.x86_64-unknown-linux-gnu.dev-dependencies]
tokio = { version = "1", package = "tokio-full" }
`);
    expect(value.dependencies[0]).toMatchObject({
      name: "tokio-full",
      alias: "tokio",
      target: "x86_64-unknown-linux-gnu",
    });
  });

  it("records an inherited dependency without claiming the workspace is missing", () => {
    const value = readDemo(`
[dependencies]
serde = { workspace = true }
`);
    expect(value.diagnostics).toEqual([]);
    expect(value.dependencies[0]).toMatchObject({
      name: "serde",
      source: "workspace",
      requirement: null,
    });
    expect(value.source_coverage.status).toBe("complete-within-scope");
  });

  it("reports a dependency that declares no source instead of inventing one", () => {
    const value = readDemo(`
[dependencies]
mystery = { optional = true }
`);
    expect(value.dependencies).toEqual([]);
    expect(value.diagnostics).toMatchObject([
      { code: "invalid-dependency-declaration" },
    ]);
  });

  it("keeps feature declarations verbatim", () => {
    const value = readDemo(`
[features]
default = ["std"]
std = []
full = ["std", "dep:serde"]
`);
    expect(value.features).toEqual([
      {
        name: "default",
        enables: ["std"],
        source_pointer: "/features/default",
      },
      { name: "std", enables: [], source_pointer: "/features/std" },
      {
        name: "full",
        enables: ["std", "dep:serde"],
        source_pointer: "/features/full",
      },
    ]);
  });

  it("keeps a path dependency's version requirement", () => {
    const value = readDemo(`
[dependencies]
helper = { path = "../helper", version = "1.2" }
`);
    expect(value.dependencies[0]).toMatchObject({
      source: "path",
      source_detail: "../helper",
      requirement: "1.2",
    });
  });
});

describe("Cargo resolver value types", () => {
  it.each([
    [
      "[workspace]\nresolver = 2",
      "/workspace/resolver",
      "invalid-manifest-form",
    ],
    [
      '[package]\nname = "demo"\nresolver.workspace = true',
      "/package/resolver",
      "invalid-package-table",
    ],
    [
      '[project]\nname = "demo"\nresolver = false',
      "/project/resolver",
      "invalid-package-table",
    ],
  ])(
    "marks coverage partial for a malformed resolver in %s",
    (toml, pointer, code) => {
      const value = read(toml);
      expect(value.workspace.resolver).toBeNull();
      expect(value.diagnostics).toMatchObject([
        { source_pointer: pointer, code },
      ]);
      expect(value.source_coverage.status).toBe("partial");
    },
  );

  it("keeps a valid package resolver when the workspace resolver is malformed", () => {
    const value = readDemo(`resolver = "2"
[workspace]
resolver = 3`);
    expect(value.workspace.resolver).toBe("2");
    expect(value.diagnostics).toMatchObject([
      { source_pointer: "/workspace/resolver" },
    ]);
    expect(value.summary.diagnostics).toBe(1);
  });

  it.each(["package", "project"])(
    "continues checking [%s] after a workspace resolver is selected",
    (section) => {
      const value = read(
        `[workspace]\nresolver = "3"\n[${section}]\nname = "demo"\nresolver = 2`,
      );
      expect(value.workspace.resolver).toBe("3");
      expect(value.source_coverage.status).toBe("partial");
      expect(value.diagnostics).toMatchObject([
        {
          code: "invalid-package-table",
          source_pointer: `/${section}/resolver`,
        },
      ]);
    },
  );
  it("keeps both malformed resolver locations while retaining no string", () => {
    const value = readDemo(`resolver = false\n[workspace]\nresolver = [2]`);
    expect(value.workspace.resolver).toBeNull();
    expect(value.source_coverage.status).toBe("partial");
    expect(value.diagnostics).toMatchObject([
      { source_pointer: "/workspace/resolver", code: "invalid-manifest-form" },
      { source_pointer: "/package/resolver", code: "invalid-package-table" },
    ]);
  });
});

describe("parseCargoManifest field validation", () => {
  it("reads the singular workspace.exclude field", () => {
    const value = read(`
[workspace]
members = ["crates/*"]
exclude = ["vendor/legacy"]
`);
    expect(value.workspace).toMatchObject({
      members: ["crates/*"],
      excludes: ["vendor/legacy"],
    });
  });

  it("accepts a workspace that omits members", () => {
    const value = readDemo(`
[workspace]
`);
    expect(value.workspace.members).toEqual([]);
    expect(value.diagnostics).toEqual([]);
  });

  it("reports a present but malformed dependency table", () => {
    const value = read(`
dependencies = ["serde"]

[package]
name = "demo"
`);
    expect(value.dependencies).toEqual([]);
    expect(value.diagnostics).toMatchObject([
      { code: "invalid-dependency-table", source_pointer: "/dependencies" },
    ]);
    expect(value.source_coverage.status).toBe("partial");
  });

  it("reports a malformed dependency field instead of applying a default", () => {
    const value = readDemo(`
[dependencies]
serde = { version = "1", optional = "yes", features = 7 }
`);
    expect(value.dependencies[0]).toMatchObject({
      name: "serde",
      optional: false,
      features: [],
    });
    expect(value.diagnostics.map((entry) => entry.code)).toEqual([
      "invalid-dependency-declaration",
    ]);
  });

  it("identifies invalid source fields even when no source can be retained", () => {
    const value = readDemo(`[dependencies]
helper = { version = 2, path = false }
`);
    expect(value.dependencies).toEqual([]);
    expect(value.diagnostics).toMatchObject([
      {
        code: "invalid-dependency-declaration",
        source_pointer: "/dependencies/helper",
        message: expect.stringContaining("version is not a string"),
      },
    ]);
    expect(value.diagnostics[0]?.message).toContain("path is not a string");
  });

  it("records inherited package settings instead of dropping them", () => {
    const value = readDemo(`version.workspace = true
edition.workspace = true
rust-version.workspace = true
`);
    expect(value.packages[0]).toMatchObject({
      version: "inherited",
      edition: "inherited",
      rust_version: "inherited",
    });
  });

  it.each([
    { edition: "2021", rejected: [] },
    {
      edition: "2024",
      rejected: ["/dev_dependencies", "/target/cfg(unix)/build_dependencies"],
    },
  ])(
    "reads legacy dependency table names in edition $edition and rejects them where Cargo does",
    ({ edition, rejected }) => {
      const value = readDemo(`edition = "${edition}"
[dev_dependencies]
scope = "1"
[build-dependencies]
helper = "1"
[target.'cfg(unix)'.build_dependencies]
tool = "1"
`);
      expect([...keyedByPointer(value).keys()]).toEqual([
        "/dev_dependencies/scope",
        "/build-dependencies/helper",
        "/target/cfg(unix)/build_dependencies/tool",
      ]);
      expect(
        value.diagnostics.map(({ code, source_pointer }) => [
          code,
          source_pointer,
        ]),
      ).toEqual(
        rejected.map((pointer) => ["invalid-dependency-table", pointer]),
      );
    },
  );
});

describe("Cargo resolver declarations", () => {
  it.each([
    ['[package]\nname = "demo"\nresolver = "9"', "9", "/package/resolver"],
    ['[project]\nname = "demo"\nresolver = "9"', "9", "/project/resolver"],
    ['[workspace]\nresolver = "9"', "9", "/workspace/resolver"],
    [
      '[package]\nname = "demo"\nresolver = "2"\n[workspace]\nresolver = "3"',
      "3",
      "/workspace/resolver",
    ],
  ])("reports partial coverage for %s", (toml, resolver, sourcePointer) => {
    const manifest = read(toml);
    expect(manifest.workspace.resolver).toBe(resolver);
    expect(manifest.source_coverage.status).toBe("partial");
    expect(manifest.diagnostics).toMatchObject([
      { code: "invalid-manifest-form", source_pointer: sourcePointer },
    ]);
  });

  it.each(["1", "2", "3"])("accepts resolver %s on its own", (resolver) => {
    const manifest = read(`[workspace]\nresolver = "${resolver}"`);
    expect(manifest.workspace.resolver).toBe(resolver);
    expect(manifest.source_coverage.status).toBe("complete-within-scope");
    expect(manifest.diagnostics).toEqual([]);
  });
});

describe("Cargo resolver selection", () => {
  it.each(["01", " 2 ", "", "02", "4"])(
    "preserves the unsupported resolver %j without coercion",
    (value) => {
      const report = readDemo(`resolver = "${value}"`);
      expect(report.workspace.resolver).toBe(value);
      expect(report.source_coverage.status).toBe("partial");
      expect(report.diagnostics).toMatchObject([
        { source_pointer: "/package/resolver", code: "invalid-manifest-form" },
      ]);
    },
  );
  it.each(["package", "project"])(
    "charges one workspace value and the diagnostic when [%s] also declares a resolver",
    (section) => {
      for (const [workspace, other] of [
        ["3", "2"],
        ["2", "2"],
        ["9", "newer"],
        ["2", "4"],
      ] as const) {
        const source = `[${section}]\nname = "demo"\nresolver = "${other}"\n[workspace]\nresolver = "${workspace}"`;
        const document = parseToml(source);
        const {
          diagnostics: [conflict],
        } = read(source);
        if (conflict === undefined)
          throw new Error("Missing resolver conflict");
        expect(conflict).toMatchObject({
          source_pointer: "/workspace/resolver",
          code: "invalid-manifest-form",
        });
        const bytes =
          2 *
          ("demo".length +
            workspace.length +
            conflict.source_pointer.length +
            conflict.message.length);
        expectFactRefusal(document, bytes - 1);
        const exact = expectResultValue(
          parseCargoManifest(document, artifact, bytes),
        );
        expect(exact.workspace.resolver).toBe(workspace);
        expect(exact.source_coverage.status).toBe("partial");
        expect(exact.diagnostics).toEqual([conflict]);
      }
    },
  );
  it.each([
    ["false", '"4"', "/workspace/resolver", "/package/resolver"],
    ['"4"', "2", "/package/resolver", "/workspace/resolver"],
  ])(
    "reports both invalid types and invalid strings for %s and %s",
    (workspace, other, malformed, unsupported) => {
      const report = readDemo(
        `resolver = ${other}\n[workspace]\nresolver = ${workspace}`,
      );
      expect(report.workspace.resolver).toBe("4");
      expect(report.diagnostics.map((d) => d.source_pointer)).toEqual([
        malformed,
        unsupported,
      ]);
    },
  );
});

describe("parseCargoManifest retained-fact allowance", () => {
  it.each([
    ['[workspace]\nresolver = "3"', 2, "3"],
    ['[package]\nname = "demo"\nresolver = "2"', 10, "2"],
    ['[project]\nname = "demo"\nresolver = "1"', 10, "1"],
    ['[package]\nname = "demo"', 8, null],
  ] as const)(
    "charges only the emitted resolver in %s",
    (toml, bytes, expected) => {
      const document = parseToml(toml);
      expectFactRefusal(document, bytes - 1);
      const manifest = expectResultValue(
        parseCargoManifest(document, artifact, bytes),
      );
      expect(manifest.workspace.resolver).toBe(expected);
    },
  );

  it.each([
    ["workspace members", { workspace: { members: [LONG, LONG] } }],
    [
      "workspace exclusions",
      { workspace: { members: ["crates/*"], exclude: [LONG, LONG] } },
    ],
    [
      "a dependency's inline features",
      {
        package: { name: "demo" },
        dependencies: { helper: { version: "1", features: [LONG, LONG] } },
      },
    ],
    [
      "a dependency alias and its source pointer",
      {
        package: { name: "demo" },
        dependencies: {
          ["a".repeat(FACT_BYTES / 3)]: { package: "real", version: "1" },
        },
      },
    ],
    [
      "each repetition of a target selector",
      {
        package: { name: "demo" },
        target: {
          ["x".repeat(FACT_BYTES / 6)]: { dependencies: { a: "1", b: "1" } },
        },
      },
    ],
    [
      "a feature name and its source pointer",
      {
        package: { name: "demo" },
        features: { ["f".repeat(FACT_BYTES / 3)]: [] },
      },
    ],
  ])("charges %s", (_name, document) => {
    expectFactRefusal(document, FACT_BYTES);
  });

  it("charges an emitted feature list once, not the discarded declaration too", () => {
    const features = ["x".repeat(FACT_BYTES * 0.3)];
    expect(
      parseCargoManifest(
        {
          package: { name: "demo" },
          dependencies: { helper: { version: "1", features } },
        },
        artifact,
        FACT_BYTES,
      ).ok,
    ).toBe(true);
  });

  it("charges only the emitted diagnostic for an unclassified dependency", () => {
    const name = "d".repeat(FACT_BYTES / 6);
    const value = expectResultValue(
      parseCargoManifest(
        {
          package: { name: "demo" },
          dependencies: { [name]: { unused: "ignored" } },
        },
        artifact,
        FACT_BYTES,
      ),
    );
    expect(value.dependencies).toEqual([]);
  });

  it("applies the default 32 MiB allowance and a raised one", () => {
    const document = { workspace: { members: ["x".repeat(17_000_000)] } };
    expectFactRefusal(document);
    const accepted = expectResultValue(
      parseCargoManifest(document, artifact, 36 * 1024 * 1024),
    );
    expect(accepted.workspace.members).toEqual(document.workspace.members);
  });
});

describe("parseCargoManifest root refusals", () => {
  it("rejects a root value that is not a table", () => {
    expect(parseCargoManifest("not a table", artifact).ok).toBe(false);
  });

  it("names the document's path and a malformed target, not a request error", () => {
    const error = expectResultError(parse(`[profile.release]\nlto = true\n`));
    expect(error).toBeInstanceOf(AnalysisTargetFailureError);
    expect(error).toMatchObject({
      operation: "inspect_cargo_manifest",
      path: artifact.path,
      failure: {
        kind: "malformed",
        format: "cargo-manifest",
        detail:
          "Manifest declares neither a [package] nor a [workspace] table.",
      },
    });
  });
});

describe("Cargo's legacy project table", () => {
  it.each(["", 'edition = "2015"', 'edition = "2018"', 'edition = "2021"'])(
    "keeps the original package pointer with %s",
    (setting) => {
      const value = read(`[project]
name = "legacy-demo"
version = "1.0.0"
${setting}
`);
      expect(value.packages).toMatchObject([
        { name: "legacy-demo", version: "1.0.0", source_pointer: "/project" },
      ]);
      expect(value.diagnostics).toEqual([]);
    },
  );

  it("rejects [project] for the 2024 edition", () => {
    expect(
      parse(`[project]
name = "legacy-demo"
edition = "2024"
`),
    ).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          detail: expect.stringContaining("[project]"),
        },
      },
    });
  });

  it("keeps unresolved edition support and field diagnostics at the declared path", () => {
    const value = read(`[project]
name = "legacy-demo"
edition.workspace = true
version = 1
`);
    expect(value.source_coverage.status).toBe("partial");
    expect(value.packages[0]).toMatchObject({
      edition: "inherited",
      source_pointer: "/project",
    });
    expect(
      value.diagnostics.map(({ source_pointer }) => source_pointer),
    ).toEqual(["/project/version", "/project"]);
  });

  it("uses [package] when both spellings are present", () => {
    const value = read(`[project]
name = "ignored"
[package]
name = "chosen"
`);
    expect(value.packages).toMatchObject([
      { name: "chosen", source_pointer: "/package" },
    ]);
  });
});

describe("parseCargoManifest source fidelity", () => {
  it("keeps the alternate registry a declaration names beside its path", () => {
    const value = readDemo(`
[dependencies]
helper = { path = "../helper", version = "1.2", registry = "internal" }
from_git = { git = "https://example.test/tool", registry = "mirror" }
from_registry = { version = "2", registry = "internal" }
`);
    const byPointer = keyedByPointer(value);
    expect(byPointer.get("/dependencies/helper")).toMatchObject({
      source: "path",
      source_detail: "../helper",
      registry: "internal",
    });
    expect(byPointer.get("/dependencies/from_git")).toMatchObject({
      source: "git",
      registry: "mirror",
    });
    expect(byPointer.get("/dependencies/from_registry")).toMatchObject({
      source: "registry",
      registry: "internal",
    });
  });

  it("keeps the registry index that cargo package writes in place of a registry name", () => {
    const value = readDemo(`version = "0.1.0"
edition = "2021"
build = false
autolib = false

[lib]
name = "demo"
path = "src/lib.rs"

[dependencies.helper]
version = "1"
registry-index = "https://example.test/index"

[dependencies.sparse]
version = "2"
registry-index = "sparse+https://user:token@example.test/index/"

[dependencies.local]
path = "../local"
version = "3"
registry-index = "https://example.test/index"

[dependencies.public]
version = "4"
`);
    expect(
      value.dependencies.map(({ name, source, source_detail, registry }) => ({
        name,
        source,
        source_detail,
        registry,
      })),
    ).toEqual([
      {
        name: "helper",
        source: "registry",
        source_detail: "https://example.test/index",
        registry: "https://example.test/index",
      },
      {
        name: "sparse",
        source: "registry",
        source_detail: "sparse+https://example.test/index/",
        registry: "sparse+https://example.test/index/",
      },
      {
        name: "local",
        source: "path",
        source_detail: "../local",
        registry: "https://example.test/index",
      },
      {
        name: "public",
        source: "registry",
        source_detail: null,
        registry: null,
      },
    ]);
    expect(value.diagnostics).toEqual([]);
    expect(value.source_coverage.status).toBe("complete-within-scope");
  });
});

describe("Cargo dependency source validation", () => {
  it.each([
    [
      'registry = "internal", registry-index = "https://example.test/index"',
      "internal",
      "registry and registry-index are both declared",
    ],
    ["path = true", null, "path is not a string"],
    ["git = 17", null, "git is not a string"],
    ["workspace = false", null, "workspace must be true"],
    ['workspace = "true"', null, "workspace must be true"],
    ["registry-index = 7", null, "registry-index is not a string"],
    ["registry = 7", null, "registry is not a string"],
    [
      'registry = 7, registry-index = "https://example.test/index"',
      "https://example.test/index",
      "registry is not a string",
    ],
  ])(
    "diagnoses invalid fields alongside a registry requirement: %s",
    (fields, registry, message) => {
      const value = readDemo(`
[dependencies]
helper = { version = "1", ${fields} }
`);
      expect(value.dependencies).toMatchObject([
        { name: "helper", source: "registry", registry },
      ]);
      expect(value.diagnostics).toMatchObject([
        {
          code: "invalid-dependency-declaration",
          source_pointer: "/dependencies/helper",
          message: expect.stringContaining(message),
        },
      ]);
      expect(value.source_coverage.status).toBe("partial");
    },
  );

  it.each(["rev", "tag", "branch"])(
    "diagnoses %s on a path dependency and leaves inherited sources undecided",
    (selector) => {
      const value = readDemo(`
[dependencies]
local = { path = "../local", ${selector} = "v1" }
inherited = { workspace = true, ${selector} = "v1" }
`);
      expect(value.diagnostics).toMatchObject([
        {
          source_pointer: "/dependencies/local",
          message: expect.stringContaining(`${selector} without git`),
        },
      ]);
      expect(value.dependencies).toMatchObject([
        { source: "path", source_detail: "../local" },
        { source: "workspace", source_detail: null },
      ]);
    },
  );

  it("diagnoses conflicting Git pins and keeps every selector", () => {
    const value = readDemo(`
[dependencies]
runner = { git = "https://example.test/runner", tag = "v2", rev = "abc" }
other = { git = "https://example.test/other", branch = "next" }
`);
    expect(value.dependencies).toMatchObject([
      { source_detail: "https://example.test/runner rev=abc tag=v2" },
      { source_detail: "https://example.test/other branch=next" },
    ]);
    expect(value.diagnostics).toMatchObject([
      {
        source_pointer: "/dependencies/runner",
        message: expect.stringContaining(
          "conflicting Git selectors (rev, tag)",
        ),
      },
    ]);
  });

  it("accepts both registry keys beside workspace = true, as Cargo does", () => {
    const value = readDemo(`
[dependencies]
helper = { workspace = true, registry = "internal", registry-index = "https://example.test/index" }
`);
    expect(value.dependencies).toMatchObject([
      { name: "helper", source: "workspace", registry: "internal" },
    ]);
    expect(value.diagnostics).toEqual([]);
  });

  it("leaves an inherited default-features unstated instead of enabled", () => {
    const value = read(`
[workspace]
members = ["crates/*"]

[workspace.dependencies]
serde = { version = "1", default-features = false }

[package]
name = "demo"

[dependencies]
inherited = { workspace = true }
explicit = { workspace = true, default-features = true }
`);
    const byPointer = keyedByPointer(value);
    expect(byPointer.get("/dependencies/inherited")).toMatchObject({
      source: "workspace",
      default_features: null,
    });
    expect(byPointer.get("/dependencies/explicit")).toMatchObject({
      source: "workspace",
      default_features: true,
    });
    expect(byPointer.get("/workspace/dependencies/serde")).toMatchObject({
      source: "registry",
      default_features: false,
    });
  });
});

describe("Cargo default feature spellings", () => {
  it("recognizes legacy default_features without inventing enabled features", () => {
    const value = readDemo(`edition = "2021"
[dependencies]
legacy = { version = "1", default_features = false }
both = { version = "1", default-features = true, default_features = false }
invalid = { version = "1", default_features = "no" }
invalid_modern = { version = "1", default-features = "no" }
`);
    const byName = new Map(
      value.dependencies.map((dependency) => [dependency.name, dependency]),
    );
    expect(byName.get("legacy")?.default_features).toBe(false);
    expect(byName.get("both")?.default_features).toBe(true);
    expect(byName.get("invalid")?.default_features).toBeNull();
    expect(byName.get("invalid_modern")?.default_features).toBeNull();
    expect(value.diagnostics).toMatchObject([
      {
        source_pointer: "/dependencies/invalid",
        message: expect.stringContaining("default_features is not a boolean"),
      },
      {
        source_pointer: "/dependencies/invalid_modern",
        message: expect.stringContaining("default-features is not a boolean"),
      },
    ]);
  });

  it("reports the unsupported legacy spelling in edition 2024", () => {
    const value = readDemo(`edition = "2024"
[dependencies]
legacy = { version = "1", default_features = false }
both = { version = "1", default-features = false, default_features = true }
`);
    const byName = new Map(
      value.dependencies.map((dependency) => [dependency.name, dependency]),
    );
    expect(byName.get("legacy")?.default_features).toBeNull();
    expect(byName.get("both")?.default_features).toBe(false);
    expect(value.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source_pointer: "/dependencies/legacy",
          message: expect.stringContaining("default_features is unsupported"),
        }),
      ]),
    );
  });

  it("keeps legacy support unknown for an inherited package edition", () => {
    const value = readDemo(`edition.workspace = true
[dependencies]
legacy = { version = "1", default_features = false }
both = { version = "1", default-features = false, default_features = true }
`);
    const byName = new Map(
      value.dependencies.map((dependency) => [dependency.name, dependency]),
    );
    expect(byName.get("legacy")?.default_features).toBeNull();
    expect(byName.get("both")?.default_features).toBe(false);
    expect(value.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining("support is unknown"),
        }),
      ]),
    );
  });

  it("diagnoses a package setting it cannot interpret instead of dropping it", () => {
    const value = readDemo(`version = 42
edition = 2024
[dependencies]
legacy = { version = "1", default_features = false }
`);
    expect(value.packages[0]).toMatchObject({ version: null, edition: null });
    expect(value.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source_pointer: "/package/version" }),
        expect.objectContaining({ source_pointer: "/package/edition" }),
      ]),
    );
    expect(value.dependencies[0]?.default_features).toBeNull();
    expect(value.source_coverage.status).toBe("partial");
  });
});

describe("Cargo package workspace membership", () => {
  it.each(["package", "project"])(
    "reports conflicting workspace roots at the selected [%s] declaration",
    (section) => {
      const value = read(`[${section}]
name = "demo"
workspace = ".."
[workspace]
members = ["lib"]
[dependencies]
helper = "1"
`);
      expect(value.diagnostics).toMatchObject([
        {
          code: "invalid-package-table",
          source_pointer: `/${section}/workspace`,
          message: expect.stringContaining("[workspace]"),
        },
      ]);
      expect(value.source_coverage.status).toBe("partial");
      expect(value.workspace.members).toEqual(["lib"]);
      expect(value.packages[0]?.is_workspace_root).toBe(true);
      expect(value.dependencies[0]?.name).toBe("helper");
    },
  );

  it("rejects a boolean workspace path without losing inherited settings", () => {
    const value = readDemo("workspace = true\nversion.workspace = true");
    expect(value.diagnostics).toMatchObject([
      { code: "invalid-package-table", source_pointer: "/package/workspace" },
    ]);
    expect(value.source_coverage.status).toBe("partial");
    expect(value.packages[0]?.version).toBe("inherited");
  });

  it("accepts a member pointing to a workspace outside the inspected file", () => {
    const value = readDemo('workspace = "../root"\nversion.workspace = true');
    expect(value.diagnostics).toEqual([]);
    expect(value.packages[0]?.is_workspace_root).toBe(false);
    expect(value.source_coverage.status).toBe("complete-within-scope");
  });
});

describe("Cargo source paths", () => {
  it("keeps a local path byte for byte instead of redacting it as a URL", () => {
    const value = readDemo(`
[dependencies]
helper = { path = "//build@cache/helper" }
`);
    expect(value.dependencies[0]?.source_detail).toBe("//build@cache/helper");
  });

  it("still redacts credentials from a git source", () => {
    const value = readDemo(`
[dependencies]
private = { git = "https://user:token@example.test/repo" }
`);
    expect(value.dependencies[0]?.source_detail).toBe(
      "https://example.test/repo",
    );
  });
});

describe("parseCargoManifest malformed sections", () => {
  it("keeps valid sibling tables after a malformed dependency table", () => {
    const value = read(`
dev-dependencies = ["serde"]

[package]
name = "demo"

[build-dependencies]
cc = "1"
`);
    expect(
      [...value.dependencies].sort((a, b) => a.name.localeCompare(b.name)),
    ).toMatchObject([{ name: "cc" }]);
    expect(value.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalid-dependency-table",
        source_pointer: "/dev-dependencies",
      }),
    ]);
  });

  it("does not invent feature entries when [features] is not a table", () => {
    const value = read(`
features = "malformed"

[package]
name = "demo"
`);
    expect(value.features).toEqual([]);
    expect(value.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalid-feature-table",
        source_pointer: "/features",
      }),
    ]);
  });

  it("does not invent target entries when [target] is not a table", () => {
    const value = read(`
target = "malformed"

[package]
name = "demo"
`);
    expect(value.dependencies).toEqual([]);
    expect(value.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalid-dependency-table",
        source_pointer: "/target",
      }),
    ]);
  });

  it("does not claim complete coverage when [patch] or [replace] overrides exist", () => {
    const value = readDemo(`
[dependencies]
helper = "1"

[patch.crates-io]
helper = { git = "https://example.test/helper" }
`);
    expect(value.source_coverage.status).toBe("partial");
    expect(value.diagnostics).toEqual([
      expect.objectContaining({
        code: "unsupported-manifest-form",
        source_pointer: "/patch",
      }),
    ]);
    expect(value.limitations.join("\n")).toContain("[patch]");
  });

  it("keeps a dependency with a feature list that is too long to spread", () => {
    const features = Array.from({ length: 200_000 }, (_, i) => `f${String(i)}`);
    const value = readDemo(
      `[dependencies]\nhelper = { version = "1", features = ${JSON.stringify(features)} }\n`,
    );
    expect(value.dependencies[0]?.features).toEqual(features);
  });
});
