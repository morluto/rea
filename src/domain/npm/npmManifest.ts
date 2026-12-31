import { isRecord, ownField } from "../../kernel/isRecord.js";
import { countJsonValues } from "../jsonValue.js";
import { redactRecordedTransportUrl } from "../recordedTransportUrl.js";
import { isStrictUtf8 } from "../strictUtf8.js";
import {
  NPM_DEPENDENCY_GROUPS,
  NPM_INSTALL_PHASES,
  type NpmDependency,
  type NpmDependencySource,
  type NpmInstallScript,
} from "./npmPackage.js";

export const MAX_NPM_MANIFEST_JSON_VALUES = 1_048_576;

const REPLACING_UTF8 = new TextDecoder("utf-8");

export type NpmManifestDecoding =
  | {
      readonly state: "decoded";
      readonly record: Record<string, unknown>;
      readonly replacedBytes: boolean;
    }
  | {
      readonly state: "unreadable";
      readonly reason: "too-many-values" | "not-a-json-object";
    };

export const decodeNpmManifest = (bytes: Uint8Array): NpmManifestDecoding => {
  const text = REPLACING_UTF8.decode(bytes);
  if (
    countJsonValues(text, MAX_NPM_MANIFEST_JSON_VALUES) >
    MAX_NPM_MANIFEST_JSON_VALUES
  )
    return { state: "unreadable", reason: "too-many-values" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { state: "unreadable", reason: "not-a-json-object" };
  }
  return isRecord(parsed)
    ? {
        state: "decoded",
        record: parsed,
        replacedBytes: !isStrictUtf8(bytes),
      }
    : { state: "unreadable", reason: "not-a-json-object" };
};

const GITHUB_SHORTHAND = /^[^\s@:/#.][^\s@:/#]*\/[^\s@:/#]+(?:#|$)/u;
const PASSWORD_ADDRESS = /^[^\s@:/#]+:[^\s/#]*@[^\s@:/#]+\.[^\s@:/#]+:/u;
const FOLDER = /^(?:file:|\.|~\/|\/|[a-z]:)/iu;
const GIT_USER_INFO =
  /^((?:git|git\+[a-z]+|ssh|github|gitlab|bitbucket|gist|sourcehut):)?[^\s/#]+@/iu;

const HOSTED_WEB_ADDRESS =
  /^(https?):\/\/(?:[^/?#]*@)?(?:www\.)?([^/?#:]+)(?::[0-9]*)?\/([^?#]*)/iu;
const HOSTED_USER_ADDRESS = /^[^/#]*@(?:www\.)?([^\s@:/#]+)[:/](?!\/)([^?#]*)/u;

const HOSTED_REPOSITORY_PATHS: ReadonlyMap<string, RegExp> = new Map([
  ["github.com", /^[^/]+\/[^/]+(?:\/|\/tree(?:\/.*)?)?$/u],
  ["bitbucket.org", /^[^/]+\/[^/]+(?:\/(?!get(?:\/|$)).*)?$/u],
  [
    "gitlab.com",
    /^(?!.*\/-\/)(?!.*\/archive\.tar\.gz)(?=.*[^/].*\/).+\/[^/]+$/u,
  ],
  ["gist.github.com", /^(?:[^/]+\/?|[^/]*\/[^/]+(?:\/(?!raw(?:\/|$)).*)?)$/u],
  ["git.sr.ht", /^[^/]+\/[^/]+(?:\/(?!archive(?:\/|$)).*)?$/u],
]);

const isHostedRepository = (spec: string): boolean => {
  const web = HOSTED_WEB_ADDRESS.exec(spec);
  if (web !== null) {
    const host = web[2]!.toLowerCase();
    return (
      (web[1]!.toLowerCase() === "https" || host === "github.com") &&
      HOSTED_REPOSITORY_PATHS.get(host)?.test(web[3]!) === true
    );
  }
  const address = HOSTED_USER_ADDRESS.exec(spec);
  return (
    address !== null &&
    HOSTED_REPOSITORY_PATHS.get(address[1]!)?.test(address[2]!) === true
  );
};

export const npmDependencySource = (spec: string): NpmDependencySource => {
  if (FOLDER.test(spec)) return "path";
  if (/^npm:/iu.test(spec)) return "alias";
  if (
    /^(?:git|git\+[a-z]+|ssh|github|gitlab|bitbucket|gist|sourcehut):/iu.test(
      spec,
    ) ||
    PASSWORD_ADDRESS.test(spec) ||
    GITHUB_SHORTHAND.test(spec) ||
    isHostedRepository(spec)
  )
    return "git";
  if (/^https?:/iu.test(spec)) return "url";
  if (/^[a-z]+:/iu.test(spec)) return "other";
  if (spec.includes("/") || /\.(?:tgz|tar\.gz|tar)$/iu.test(spec))
    return "path";
  return spec.includes(":") ? "other" : "registry";
};

const redactDependencySpec = (
  spec: string,
  source: NpmDependencySource,
): Pick<NpmDependency, "spec" | "credentials_redacted"> => {
  if (FOLDER.test(spec)) return { spec };
  const recorded = redactRecordedTransportUrl(spec);
  if (recorded.url_credentials_redacted)
    return { spec: recorded.url, credentials_redacted: true };
  if (source !== "git" || !GIT_USER_INFO.test(spec)) return { spec };
  return {
    spec: spec.replace(GIT_USER_INFO, "$1"),
    credentials_redacted: true,
  };
};

export const npmInstallScripts = (
  record: Record<string, unknown>,
  location: string,
  hasBindingGyp: boolean,
): NpmInstallScript[] => {
  const scripts = ownField(record, "scripts");
  const declared = (phase: string): string | undefined => {
    const command = isRecord(scripts) ? ownField(scripts, phase) : undefined;
    return typeof command === "string" && command !== "" ? command : undefined;
  };
  const impliedBuild =
    hasBindingGyp &&
    ownField(record, "gypfile") !== false &&
    declared("install") === undefined &&
    declared("preinstall") === undefined;
  const rows: NpmInstallScript[] = [];
  for (const phase of NPM_INSTALL_PHASES) {
    const command = declared(phase);
    if (command !== undefined)
      rows.push({ location, phase, command, source: "package.json" });
    else if (phase === "install" && impliedBuild)
      rows.push({
        location,
        phase,
        command: "node-gyp rebuild",
        source: "binding.gyp",
      });
  }
  return rows;
};

export interface NpmManifestFacts {
  readonly name: string | null;
  readonly version: string | null;
  readonly dependencies: NpmDependency[];
  readonly bundleDependencies: string[];
  readonly devDependencies: number;
  readonly unreadFields: string[];
  readonly unreadSpecs: number;
}

const bundledNames = (record: Record<string, unknown>): string[] => {
  const declared = Object.hasOwn(record, "bundleDependencies")
    ? record.bundleDependencies
    : ownField(record, "bundledDependencies");
  if (Array.isArray(declared))
    return declared.filter((name): name is string => typeof name === "string");
  const named = declared === true ? ownField(record, "dependencies") : declared;
  return isRecord(named) ? Object.keys(named) : [];
};

export const readNpmManifestFacts = (
  record: Record<string, unknown>,
): NpmManifestFacts => {
  const unreadFields: string[] = [];
  const text = (field: string): string | null => {
    const value = ownField(record, field);
    if (typeof value === "string" && value !== "") return value;
    unreadFields.push(field);
    return null;
  };
  const group = (field: string): Record<string, unknown> => {
    const value = ownField(record, field);
    if (isRecord(value)) return value;
    if (value !== undefined && value !== null) unreadFields.push(field);
    return {};
  };
  const name = text("name");
  const version = text("version");
  const dependencies: NpmDependency[] = [];
  let unreadSpecs = 0;
  for (const field of NPM_DEPENDENCY_GROUPS)
    for (const [dependency, spec] of Object.entries(group(field))) {
      if (typeof spec !== "string") {
        unreadSpecs += 1;
        continue;
      }
      const source = npmDependencySource(spec);
      dependencies.push({
        group: field,
        name: dependency,
        ...redactDependencySpec(spec, source),
        source,
      });
    }
  return {
    name,
    version,
    dependencies,
    bundleDependencies: bundledNames(record),
    devDependencies: Object.keys(group("devDependencies")).length,
    unreadFields,
    unreadSpecs,
  };
};
