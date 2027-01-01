import type { AnalysisError } from "../analysisErrorBase.js";
import {
  type AnalysisResourceConstraintError,
  AnalysisTargetFailureError,
} from "../analysisErrorCore.js";
import { Budget } from "../budget.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import { isRecord } from "../../kernel/isRecord.js";
import { decodeLimit } from "../parseFailure.js";
import { parseLimitConstraint } from "../parseFailureAnalysisError.js";
import { parseRecordedTransportUrl } from "../recordedTransportUrl.js";
import { err, ok, type Result } from "../result.js";
import {
  CARGO_MANIFEST_FACT_BYTES,
  CARGO_MANIFEST_OPERATION,
  cargoManifestBudgetLimit,
  type CargoDependency,
  type CargoManifest,
} from "./cargoManifest.js";

type CargoManifestArtifact = CargoManifest["artifact"];
type DiagnosticCode = CargoManifest["diagnostics"][number]["code"];

const record = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined;
const pointerPart = (value: string): string =>
  value.replaceAll("~", "~0").replaceAll("/", "~1");
const identity = (prefix: string, facts: unknown) =>
  `${prefix}_${digestCanonicalValue(facts)}`;

const stringArray = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === "string")
    ? (value as string[])
    : undefined;

const DEPENDENCY_TABLES = [
  "dependencies",
  "dev-dependencies",
  "dev_dependencies",
  "build-dependencies",
  "build_dependencies",
] as const;

const INVENTORIED_TABLES = [...DEPENDENCY_TABLES, "target", "features"];
const PACKAGE_TARGET_ARRAYS = ["bin", "example", "test", "bench"];
const PACKAGE_ONLY_SECTIONS = [
  ...INVENTORIED_TABLES,
  "lib",
  "badges",
  "lints",
  "hints",
  ...PACKAGE_TARGET_ARRAYS,
];

const virtualWorkspaceDiagnostic = (
  name: string,
  value: unknown,
): string | undefined => {
  if (value === undefined) return undefined;
  const arrayTarget = PACKAGE_TARGET_ARRAYS.includes(name);
  if (arrayTarget) {
    if (isRecord(value))
      return `[${name}] is a single table. Declare [[${name}]] in a package manifest instead.`;
    if (!Array.isArray(value))
      return `${name} must be an array of tables. Declare [[${name}]] in a package manifest.`;
  } else if (!isRecord(value)) {
    if (INVENTORIED_TABLES.includes(name)) return undefined;
    return `${name} must be a table. Declare [${name}] in a package manifest.`;
  }
  if (name === "lints")
    return "[lints] requires a root package. Use [workspace.lints] for shared lints or move [lints] to a package manifest.";
  const section = arrayTarget ? `[[${name}]]` : `[${name}]`;
  return `${section} requires a root package. Move it to a package manifest or declare a root [package].`;
};

interface DependencyTable {
  readonly pointer: string;
  readonly target: string | null;
  readonly declaredBy: "package" | "workspace";
  readonly development: boolean;
  readonly legacyName?: "dev_dependencies" | "build_dependencies";
  readonly entries: Record<string, unknown>;
}

const tableFailure = (
  value: unknown,
): "absent" | "malformed" | Record<string, unknown> => {
  if (value === undefined) return "absent";
  const entries = record(value);
  if (entries === undefined) return "malformed";
  return entries;
};

const expandedBytes = (value: string): number => value.length * 2;

const retainedFactsRefusal = (
  attemptedBytes: number,
  maxFactBytes: number,
): AnalysisResourceConstraintError =>
  parseLimitConstraint(
    CARGO_MANIFEST_OPERATION,
    "memory",
    decodeLimit(
      "cargo-toml",
      `Cargo manifest declarations retain facts above the ${String(maxFactBytes)}-byte max_fact_bytes allowance; the last inventory step would add ${String(attemptedBytes)} bytes.`,
      { name: "max_fact_bytes", maximum: maxFactBytes },
    ),
    {
      legacyMaximumKey: "max_fact_bytes",
      reportedLimitContext: { attempted_bytes: attemptedBytes },
      limit: cargoManifestBudgetLimit("max_fact_bytes", maxFactBytes),
      retryable: false,
    },
  );

const expandedBytesOf = (value: unknown, seen = new Set<object>()): number => {
  if (typeof value === "string") return expandedBytes(value);
  if (typeof value === "number" || typeof value === "boolean")
    return String(value).length;
  if (typeof value !== "object" || value === null) return 0;
  if (seen.has(value)) return 0;
  seen.add(value);
  const entries = Array.isArray(value)
    ? value.map((item) => expandedBytesOf(item, seen))
    : Object.entries(value).flatMap(([key, item]) => [
        expandedBytes(key),
        expandedBytesOf(item, seen),
      ]);
  return entries.reduce((total, bytes) => total + bytes, 0);
};

const credentialFree = (value: string): string => {
  const { credentials } = parseRecordedTransportUrl(value);
  if (credentials === "ambiguous") {
    const parsed = URL.parse(value);
    if (parsed === null) return value;
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  }
  return credentials === null
    ? value
    : `${value.slice(0, credentials.start)}${value.slice(credentials.end)}`;
};

const GIT_SELECTORS = ["rev", "tag", "branch"] as const;
interface SourceSelectors {
  readonly git: readonly (typeof GIT_SELECTORS)[number][];
  readonly inheritance: "direct" | "inherited" | "invalid";
}
const sourceSelectors = (
  declaration: Record<string, unknown>,
  declaredBy: DependencyTable["declaredBy"],
): SourceSelectors => {
  const marker = declaredBy === "package" ? declaration.workspace : undefined;
  return {
    git: GIT_SELECTORS.filter((key) => typeof declaration[key] === "string"),
    inheritance:
      marker === undefined
        ? "direct"
        : marker === true
          ? "inherited"
          : "invalid",
  };
};

const classify = (
  declaration: Record<string, unknown>,
  { git: selectors, inheritance }: SourceSelectors,
):
  | {
      readonly source: CargoDependency["source"];
      readonly sourceDetail: string | null;
      readonly requirement: string | null;
      readonly registry: string | null;
    }
  | undefined => {
  const version =
    typeof declaration.version === "string" ? declaration.version : null;
  const declaredRegistry = [
    declaration.registry,
    declaration["registry-index"],
  ].find((value) => typeof value === "string");
  const registry =
    declaredRegistry === undefined ? null : credentialFree(declaredRegistry);
  if (inheritance === "inherited")
    return {
      source: "workspace",
      sourceDetail: null,
      requirement: version,
      registry,
    };
  const path = declaration.path;
  if (typeof path === "string")
    return {
      source: "path",
      sourceDetail: path,
      requirement: version,
      registry,
    };
  const git = declaration.git;
  if (typeof git === "string") {
    const revision = selectors.map(
      (key) => `${key}=${String(declaration[key])}`,
    );
    return {
      source: "git",
      sourceDetail: [credentialFree(git), ...revision].join(" "),
      requirement: version,
      registry,
    };
  }
  if (version !== null)
    return {
      source: "registry",
      sourceDetail: registry,
      requirement: version,
      registry,
    };
  return undefined;
};

const defaultFeatures = (
  declaration: Record<string, unknown>,
  source: CargoDependency["source"],
  legacyStatus: "supported" | "unsupported" | "unknown",
): boolean | null => {
  const modern = declaration["default-features"];
  if (modern !== undefined) return typeof modern === "boolean" ? modern : null;
  if (
    declaration.default_features !== undefined &&
    legacyStatus !== "supported"
  )
    return null;
  const declared = declaration.default_features;
  if (typeof declared === "boolean") return declared;
  if (declared !== undefined) return null;
  return source === "workspace" ? null : true;
};

const declarationProblems = (
  declaration: Record<string, unknown>,
  table: DependencyTable,
  legacyStatus: "supported" | "unsupported" | "unknown",
  { git: selectors, inheritance }: SourceSelectors,
): string[] => {
  const problems: string[] = [];
  if (
    declaration.optional !== undefined &&
    typeof declaration.optional !== "boolean"
  )
    problems.push("optional is not a boolean");
  else if (declaration.optional === true) {
    if (table.declaredBy === "workspace")
      problems.push("optional = true in [workspace.dependencies]");
    else if (table.development)
      problems.push("optional = true on a development dependency");
  }
  if (
    declaration["default-features"] !== undefined &&
    typeof declaration["default-features"] !== "boolean"
  )
    problems.push("default-features is not a boolean");
  if (
    declaration.default_features !== undefined &&
    typeof declaration.default_features !== "boolean"
  )
    problems.push("default_features is not a boolean");
  if (
    declaration.default_features !== undefined &&
    legacyStatus === "unsupported"
  )
    problems.push("default_features is unsupported in edition 2024 or later");
  if (declaration.default_features !== undefined && legacyStatus === "unknown")
    problems.push(
      "default_features support is unknown because the package edition is inherited or unreadable",
    );
  if (
    declaration.features !== undefined &&
    stringArray(declaration.features) === undefined
  )
    problems.push("features is not an array of strings");
  if (inheritance === "invalid") problems.push("workspace must be true");
  for (const key of [
    "package",
    "version",
    "path",
    "git",
    "registry",
    "registry-index",
    ...GIT_SELECTORS,
  ]) {
    if (declaration[key] !== undefined && typeof declaration[key] !== "string")
      problems.push(`${key} is not a string`);
  }
  if (
    typeof declaration.path === "string" &&
    typeof declaration.git === "string"
  )
    problems.push("path and git are both declared");
  if (inheritance !== "inherited" && selectors.length > 0) {
    if (declaration.git === undefined)
      problems.push(`${selectors.join(", ")} without git`);
    else if (typeof declaration.git === "string" && selectors.length > 1)
      problems.push(`conflicting Git selectors (${selectors.join(", ")})`);
  }
  if (
    inheritance !== "inherited" &&
    typeof declaration.registry === "string" &&
    typeof declaration["registry-index"] === "string"
  )
    problems.push("registry and registry-index are both declared");
  return problems;
};

class CargoInventory {
  readonly packages: CargoManifest["packages"] = [];
  readonly dependencies: CargoDependency[] = [];
  readonly features: CargoManifest["features"] = [];
  readonly diagnostics: CargoManifest["diagnostics"] = [];
  readonly dependencyCounts = {
    workspace_dependencies: 0,
    inherited_dependencies: 0,
    git_dependencies: 0,
    path_dependencies: 0,
    target_dependencies: 0,
  };
  packageLegacyStatus: "supported" | "unsupported" | "unknown" = "supported";
  readonly #retainedFacts: Budget;

  constructor(
    readonly artifact: CargoManifestArtifact,
    readonly maxFactBytes: number,
  ) {
    this.#retainedFacts = new Budget(maxFactBytes);
  }

  retain(
    ...values: readonly (string | readonly string[])[]
  ): Result<void, AnalysisError> {
    return this.reserve(expandedBytesOf(values));
  }

  retainSource(...values: readonly unknown[]): Result<void, AnalysisError> {
    return this.reserve(expandedBytesOf(values));
  }

  reserve(bytes: number): Result<void, AnalysisError> {
    return this.#retainedFacts.tryCharge(bytes)
      ? ok(undefined)
      : err(retainedFactsRefusal(bytes, this.maxFactBytes));
  }

  diagnostic(
    code: DiagnosticCode,
    pointer: string,
    message: string,
  ): Result<void, AnalysisError> {
    const admitted = this.retain(message, pointer);
    if (!admitted.ok) return admitted;
    this.diagnostics.push({
      diagnostic_id: identity("cargo_diagnostic", [
        this.artifact.sha256,
        pointer,
        code,
      ]),
      source_pointer: pointer,
      code,
      message,
    });
    return ok(undefined);
  }

  #recordDependency(dependency: CargoDependency): void {
    this.dependencies.push(dependency);
    const counts = this.dependencyCounts;
    if (dependency.declared_by === "workspace") counts.workspace_dependencies++;
    if (dependency.source === "workspace") counts.inherited_dependencies++;
    if (dependency.source === "git") counts.git_dependencies++;
    if (dependency.source === "path") counts.path_dependencies++;
    if (dependency.target !== null) counts.target_dependencies++;
  }

  dependency(
    key: string,
    value: unknown,
    table: DependencyTable,
    pointer: string,
  ): Result<void, AnalysisError> {
    const declaredBy = table.declaredBy;
    const declaration =
      typeof value === "string" ? { version: value } : record(value);
    if (declaration === undefined) {
      const admitted = this.retain(key, pointer, table.target ?? "");
      if (!admitted.ok) return admitted;
      this.#recordDependency({
        dependency_id: identity("cargo_dependency", [
          this.artifact.sha256,
          pointer,
          key,
        ]),
        dependency_key: identity("cargo_dependency_key", [key, table.pointer]),
        name: key,
        alias: null,
        requirement: null,
        source: "unknown",
        source_detail: null,
        registry: null,
        declared_by: declaredBy,
        optional: false,
        default_features: true,
        features: [],
        target: table.target,
        source_pointer: pointer,
      });
      return this.diagnostic(
        "invalid-dependency-declaration",
        pointer,
        `Dependency "${key}" is neither a version requirement string nor a table.`,
      );
    }
    const selectors = sourceSelectors(declaration, declaredBy);
    const classified = classify(declaration, selectors);
    const legacyStatus =
      declaredBy === "package" ? this.packageLegacyStatus : "supported";
    const problems = declarationProblems(
      declaration,
      table,
      legacyStatus,
      selectors,
    );
    if (classified === undefined)
      problems.push("no usable version, path, git or workspace source");
    if (problems.length > 0) {
      const recorded = this.diagnostic(
        "invalid-dependency-declaration",
        pointer,
        `Dependency "${key}" declares ${problems.join("; ")}.`,
      );
      if (!recorded.ok) return recorded;
    }
    if (classified === undefined) return ok(undefined);
    const packageName = declaration.package;
    const alias = typeof packageName === "string" ? key : null;
    const name = typeof packageName === "string" ? packageName : key;
    const features = stringArray(declaration.features) ?? [];
    const retained = this.retain(
      pointer,
      name,
      alias ?? "",
      table.target ?? "",
      classified.sourceDetail ?? "",
      classified.registry ?? "",
      classified.requirement ?? "",
      features,
    );
    if (!retained.ok) return retained;
    this.#recordDependency({
      dependency_id: identity("cargo_dependency", [
        this.artifact.sha256,
        pointer,
        key,
      ]),
      dependency_key: identity("cargo_dependency_key", [key, table.pointer]),
      name,
      alias,
      requirement: classified.requirement,
      source: classified.source,
      source_detail: classified.sourceDetail,
      registry: classified.registry,
      declared_by: declaredBy,
      optional: declaration.optional === true,
      default_features: defaultFeatures(
        declaration,
        classified.source,
        legacyStatus,
      ),
      features,
      target: table.target,
      source_pointer: pointer,
    });
    return ok(undefined);
  }
}

const readResolver = (
  inventory: CargoInventory,
  workspaceValue: unknown,
  packageKey: "package" | "project",
  packageValue: unknown,
): Result<string | null, AnalysisError> => {
  const declarations = [
    ["workspace", workspaceValue],
    [packageKey, packageValue],
  ] as const;
  let selected:
    | {
        readonly section: (typeof declarations)[number][0];
        readonly value: string;
      }
    | undefined;
  for (const [section, value] of declarations) {
    if (value === undefined) continue;
    if (typeof value !== "string") {
      const recorded = inventory.diagnostic(
        section === "workspace"
          ? "invalid-manifest-form"
          : "invalid-package-table",
        `/${section}/resolver`,
        `[${section}].resolver is not a string.`,
      );
      if (!recorded.ok) return recorded;
      continue;
    }
    if (selected !== undefined) {
      const recorded = inventory.diagnostic(
        "invalid-manifest-form",
        "/workspace/resolver",
        `Cargo rejects a resolver declared in both [workspace] and [${packageKey}].`,
      );
      return recorded.ok ? ok(selected.value) : recorded;
    }
    selected = { section, value };
  }
  if (selected === undefined) return ok(null);
  const { section, value } = selected;
  if (value !== "1" && value !== "2" && value !== "3") {
    const recorded = inventory.diagnostic(
      "invalid-manifest-form",
      `/${section}/resolver`,
      `[${section}].resolver must be one of "1", "2", or "3".`,
    );
    if (!recorded.ok) return recorded;
  }
  return ok(value);
};

const rootFailure = (path: string, message: string) =>
  err(
    new AnalysisTargetFailureError(CARGO_MANIFEST_OPERATION, path, {
      format: "cargo-manifest",
      kind: "malformed",
      detail: message,
    }),
  );

export function* parseCargoManifestSteps(
  document: unknown,
  artifact: CargoManifestArtifact,
  maxFactBytes: number = CARGO_MANIFEST_FACT_BYTES,
): Generator<void, Result<CargoManifest, AnalysisError>> {
  const table = record(document);
  if (table === undefined)
    return rootFailure(
      artifact.path,
      "Expected a TOML document at the root of the manifest.",
    );

  const inventory = new CargoInventory(artifact, maxFactBytes);
  const workspace = record(table.workspace);
  const packageKey =
    table.package === undefined && table.project !== undefined
      ? "project"
      : "package";
  const packageTable = record(table[packageKey]);

  if (table.workspace !== undefined && workspace === undefined)
    return rootFailure(
      artifact.path,
      "[workspace] is present but is not a table.",
    );
  if (table[packageKey] !== undefined && packageTable === undefined)
    return rootFailure(
      artifact.path,
      `[${packageKey}] is present but is not a table.`,
    );

  if (packageTable === undefined && workspace === undefined)
    return rootFailure(
      artifact.path,
      "Manifest declares neither a [package] nor a [workspace] table.",
    );

  const members = stringArray(workspace?.members) ?? [];
  const excludes = stringArray(workspace?.exclude) ?? [];
  const declaration = readResolver(
    inventory,
    workspace?.resolver,
    packageKey,
    packageTable?.resolver,
  );
  if (!declaration.ok) return declaration;
  const resolver = declaration.value;
  const workspaceAdmitted = inventory.retainSource(members, excludes, resolver);
  if (!workspaceAdmitted.ok) return workspaceAdmitted;
  for (const [field, present] of [
    ["members", workspace?.members],
    ["exclude", workspace?.exclude],
  ] as const)
    if (present !== undefined && stringArray(present) === undefined) {
      const recorded = inventory.diagnostic(
        "invalid-manifest-form",
        `/workspace/${field}`,
        `workspace.${field} is not an array of strings.`,
      );
      if (!recorded.ok) return recorded;
    }
  const dependencyTables: DependencyTable[] = [];
  const collectTables = (
    container: Record<string, unknown>,
    prefix: string,
    target: string | null,
  ): Result<void, AnalysisError> => {
    for (const name of DEPENDENCY_TABLES) {
      const entries = tableFailure(container[name]);
      if (entries === "absent") continue;
      if (entries === "malformed") {
        const recorded = inventory.diagnostic(
          "invalid-dependency-table",
          `${prefix}${name}`,
          `[${prefix.slice(1)}${name}] is present but is not a table.`,
        );
        if (!recorded.ok) return recorded;
        continue;
      }
      dependencyTables.push({
        pointer: `${prefix}${name}`,
        target,
        declaredBy: "package",
        development:
          name === "dev-dependencies" ||
          (name === "dev_dependencies" &&
            container["dev-dependencies"] === undefined),
        ...(name === "dev_dependencies" || name === "build_dependencies"
          ? { legacyName: name }
          : {}),
        entries,
      });
    }
    return ok(undefined);
  };

  const rootTables = collectTables(table, "/", null);
  if (!rootTables.ok) return rootTables;

  const targetField = tableFailure(table.target);
  if (targetField === "malformed") {
    const recorded = inventory.diagnostic(
      "invalid-dependency-table",
      "/target",
      "[target] is present but is not a table.",
    );
    if (!recorded.ok) return recorded;
  }
  if (targetField !== "absent" && targetField !== "malformed")
    for (const [condition, value] of Object.entries(targetField)) {
      yield;
      const container = record(value);
      const pointer = `/target/${pointerPart(condition)}/`;
      if (container === undefined) {
        const recorded = inventory.diagnostic(
          "invalid-dependency-table",
          `/target/${pointerPart(condition)}`,
          `Target "${condition}" is not a table.`,
        );
        if (!recorded.ok) return recorded;
        continue;
      }
      const collected = collectTables(container, pointer, condition);
      if (!collected.ok) return collected;
    }

  if (workspace !== undefined) {
    const inherited = tableFailure(workspace.dependencies);
    if (inherited === "malformed") {
      const recorded = inventory.diagnostic(
        "invalid-dependency-table",
        "/workspace/dependencies",
        "workspace.dependencies is not a table.",
      );
      if (!recorded.ok) return recorded;
    } else if (inherited !== "absent")
      dependencyTables.push({
        pointer: "/workspace/dependencies",
        target: null,
        declaredBy: "workspace",
        development: false,
        entries: inherited,
      });
  }

  if (packageTable !== undefined) {
    const name = packageTable.name;
    if (typeof name !== "string")
      return rootFailure(
        artifact.path,
        `[${packageKey}].name is absent or is not a string.`,
      );
    const workspacePath = packageTable.workspace;
    if (
      workspacePath !== undefined &&
      (typeof workspacePath !== "string" || workspace !== undefined)
    ) {
      const recorded = inventory.diagnostic(
        "invalid-package-table",
        `/${packageKey}/workspace`,
        typeof workspacePath !== "string"
          ? `[${packageKey}].workspace must be a string path to a workspace root.`
          : `[${packageKey}].workspace cannot be declared alongside [workspace].`,
      );
      if (!recorded.ok) return recorded;
    }
    const inheritedSetting = (value: unknown): "inherited" | string | null => {
      if (typeof value === "string") return value;
      const nested = record(value);
      return nested?.workspace === true ? "inherited" : null;
    };
    for (const field of ["version", "edition", "rust-version"]) {
      const value = packageTable[field];
      if (value === undefined || inheritedSetting(value) !== null) continue;
      const recorded = inventory.diagnostic(
        "invalid-package-table",
        `/${packageKey}/${field}`,
        `[${packageKey}].${field} is neither a string nor a \`workspace = true\` inheritance.`,
      );
      if (!recorded.ok) return recorded;
    }
    const version = inheritedSetting(packageTable.version);
    const edition = inheritedSetting(packageTable.edition);
    const rustVersion = inheritedSetting(packageTable["rust-version"]);
    if (packageTable.edition !== undefined) {
      if (
        edition !== null &&
        /^\d{4}$/u.test(edition) &&
        Number(edition) >= 2024
      )
        inventory.packageLegacyStatus = "unsupported";
      else if (edition !== "2015" && edition !== "2018" && edition !== "2021")
        inventory.packageLegacyStatus = "unknown";
    }
    if (packageKey === "project") {
      if (inventory.packageLegacyStatus === "unsupported")
        return rootFailure(
          artifact.path,
          "[project] is unsupported in edition 2024 or later. Use [package].",
        );
      if (inventory.packageLegacyStatus === "unknown") {
        const recorded = inventory.diagnostic(
          "invalid-package-table",
          "/project",
          "[project] support is unknown because the package edition could not be established.",
        );
        if (!recorded.ok) return recorded;
      }
    }
    const admitted = inventory.retain(
      name,
      typeof version === "string" ? version : "",
      typeof edition === "string" ? edition : "",
      typeof rustVersion === "string" ? rustVersion : "",
    );
    if (!admitted.ok) return admitted;
    inventory.packages.push({
      package_id: identity("cargo_package", [artifact.sha256, name]),
      name,
      version,
      edition,
      rust_version: rustVersion,
      source_pointer: `/${packageKey}`,
      is_workspace_root: workspace !== undefined,
    });
  } else {
    for (const name of PACKAGE_ONLY_SECTIONS) {
      const message = virtualWorkspaceDiagnostic(name, table[name]);
      if (message === undefined) continue;
      const recorded = inventory.diagnostic(
        "invalid-manifest-form",
        `/${name}`,
        message,
      );
      if (!recorded.ok) return recorded;
    }
  }

  for (const dependencyTable of dependencyTables) {
    yield;
    const { legacyName } = dependencyTable;
    if (
      legacyName !== undefined &&
      inventory.packageLegacyStatus === "unsupported"
    ) {
      const recorded = inventory.diagnostic(
        "invalid-dependency-table",
        dependencyTable.pointer,
        `Cargo edition 2024 or later does not support "${legacyName}". Use "${legacyName.replace("_", "-")}".`,
      );
      if (!recorded.ok) return recorded;
    }
    for (const [key, value] of Object.entries(dependencyTable.entries)) {
      yield;
      const pointer = `${dependencyTable.pointer}/${pointerPart(key)}`;
      const added = inventory.dependency(key, value, dependencyTable, pointer);
      if (!added.ok) return added;
    }
  }

  const featuresField = tableFailure(table.features);
  if (featuresField === "malformed") {
    const recorded = inventory.diagnostic(
      "invalid-feature-table",
      "/features",
      "[features] is present but is not a table.",
    );
    if (!recorded.ok) return recorded;
  }
  if (featuresField !== "absent" && featuresField !== "malformed")
    for (const [name, value] of Object.entries(featuresField)) {
      yield;
      const enables = stringArray(value);
      if (enables === undefined) {
        const recorded = inventory.diagnostic(
          "invalid-feature-table",
          `/features/${pointerPart(name)}`,
          `Feature "${name}" is not an array of strings.`,
        );
        if (!recorded.ok) return recorded;
        continue;
      }
      const pointer = `/features/${pointerPart(name)}`;
      const admitted = inventory.retainSource(name, pointer, enables);
      if (!admitted.ok) return admitted;
      inventory.features.push({
        name,
        enables,
        source_pointer: pointer,
      });
    }

  const uninventoriedOverrides = ["patch", "replace"].filter(
    (name) => table[name] !== undefined,
  );
  for (const name of uninventoriedOverrides) {
    const recorded = inventory.diagnostic(
      "unsupported-manifest-form",
      `/${name}`,
      `[${name}] overrides dependency sources and is not inventoried; source coverage is partial.`,
    );
    if (!recorded.ok) return recorded;
  }

  return ok({
    manifest_id: `cargo_manifest_${artifact.sha256}`,
    format: "cargo-toml",
    artifact,
    workspace: {
      members,
      excludes,
      resolver,
    },
    packages: inventory.packages,
    dependencies: inventory.dependencies,
    features: inventory.features,
    diagnostics: inventory.diagnostics,
    summary: {
      packages: inventory.packages.length,
      dependencies: inventory.dependencies.length,
      ...inventory.dependencyCounts,
      diagnostics: inventory.diagnostics.length,
    },
    source_coverage: {
      scope: "single-manifest-declarations",
      status:
        inventory.diagnostics.length === 0
          ? "complete-within-scope"
          : "partial",
      lockfile: "not-read",
      resolution: "not-attempted",
      workspace_member_manifests: "not-read",
      build_scripts: "not-executed",
      duplicate_toml_tables: "rejected",
    },
    limitations: [
      "Only the supplied Cargo.toml is read; workspace member manifests and Cargo.lock are not.",
      "Declared requirements are inventoried as written and never resolved against a registry.",
      "Target conditions are recorded as declared and are not evaluated for this host.",
      "Dependency aliases keep the manifest key and the package name apart; neither is verified.",
      "A `workspace = true` declaration records inheritance without reading the parent workspace.",
      "`[patch]` and `[replace]` source overrides are not inventoried; their presence makes source coverage partial.",
    ],
  });
}

export const parseCargoManifest = (
  document: unknown,
  artifact: CargoManifestArtifact,
  maxFactBytes?: number,
): Result<CargoManifest, AnalysisError> => {
  const steps = parseCargoManifestSteps(document, artifact, maxFactBytes);
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
};
