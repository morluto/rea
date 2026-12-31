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
const FOLDER = /^(?:file:|\.|~\/|[\\/]|[a-z]:)/iu;
const URL_SCHEME = /^\s*[a-z][a-z0-9+.-]*:\/\//iu;
const GIT_USER_INFO =
  /^((?:git|git\+[a-z]+|ssh|github|gitlab|bitbucket|gist|sourcehut):)?[^\s/#]+@/iu;

interface RepositoryAddress {
  readonly host: string;
  readonly path: string;
}

const beforeFirst = (text: string, delimiter: RegExp): string => {
  const index = text.search(delimiter);
  return index === -1 ? text : text.slice(0, index);
};

const webAddress = (spec: string): RepositoryAddress | undefined => {
  const scheme = /^https?:\/\//iu.exec(spec)?.[0];
  if (scheme === undefined) return undefined;
  const address = beforeFirst(spec.slice(scheme.length), /[?#]/u);
  const slash = address.indexOf("/");
  if (slash === -1) return undefined;
  const authority = address.slice(0, slash);
  const server = authority.slice(authority.lastIndexOf("@") + 1);
  const host = beforeFirst(server, /:/u).toLowerCase();
  return scheme.toLowerCase() === "https://" ||
    host === "github.com" ||
    host === "www.github.com"
    ? { host, path: address.slice(slash + 1) }
    : undefined;
};

const userAddress = (spec: string): RepositoryAddress | undefined => {
  const at = beforeFirst(spec, /[/#]/u).lastIndexOf("@");
  if (at === -1) return undefined;
  const address = beforeFirst(spec.slice(at + 1), /[?#]/u);
  const host = beforeFirst(address, /[:/]/u);
  const path = address.slice(host.length + 1);
  return address.startsWith(":/", host.length) ? undefined : { host, path };
};

const isPasswordAddress = (spec: string): boolean => {
  const address = beforeFirst(spec, /[\s/#]/u);
  const at = address.lastIndexOf("@");
  const passwordStart = address.indexOf(":");
  const hostEnd = address.indexOf(":", at + 1);
  return (
    passwordStart > 0 &&
    passwordStart < address.indexOf("@") &&
    address.slice(at + 2, Math.max(hostEnd - 1, 0)).includes(".")
  );
};

const namesRepository = ({ host, path }: RepositoryAddress): boolean => {
  const [user, project, kind] = path.split("/", 3);
  const hasProject = Boolean(user && project && project !== ".git");
  switch (host.replace(/^www\./u, "")) {
    case "github.com":
      return hasProject && (!kind || kind === "tree");
    case "bitbucket.org":
      return hasProject && kind !== "get";
    case "git.sr.ht":
      return hasProject && kind !== "archive";
    case "gist.github.com":
      return Boolean(user || project) && kind !== "raw";
    case "gitlab.com": {
      const last = path.slice(path.lastIndexOf("/") + 1);
      return (
        path.lastIndexOf("/") > 0 &&
        last !== "" &&
        last !== ".git" &&
        !path.includes("/-/") &&
        !path.includes("/archive.tar.gz")
      );
    }
    default:
      return false;
  }
};

const isHostedRepository = (spec: string): boolean => {
  const address = webAddress(spec) ?? userAddress(spec);
  return address !== undefined && namesRepository(address);
};

export const npmDependencySource = (spec: string): NpmDependencySource => {
  if (FOLDER.test(spec)) return "path";
  if (/^npm:/iu.test(spec)) return "alias";
  if (
    /^(?:git|git\+[a-z]+|ssh|github|gitlab|bitbucket|gist|sourcehut):/iu.test(
      spec,
    ) ||
    isPasswordAddress(spec) ||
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
  if (FOLDER.test(spec) || (source === "path" && !URL_SCHEME.test(spec)))
    return { spec };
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
