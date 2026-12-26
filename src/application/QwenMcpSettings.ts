import { realpath } from "node:fs/promises";
import { parse, type ParseError } from "jsonc-parser";
import { posix, win32 } from "node:path";
import { err, ok, type Result } from "../domain/result.js";
import { canonicalCallerPath } from "../filesystem/canonicalCallerPath.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { isRecord } from "../kernel/isRecord.js";
import { errorMessage } from "../kernel/errorMessage.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import {
  effectiveClientServer,
  type ClientConfigurationDocument,
} from "./ClientConfigurationDocument.js";
import {
  readConfigurationFile,
  readConfigurationText,
  type ClientConfigurationFileError,
} from "./ClientConfigurationFiles.js";

export interface QwenMcpPaths {
  readonly home: string;
  readonly user: string;
  readonly defaults: string;
  readonly system: string;
  readonly trust: string;
  readonly platform: NodeJS.Platform;
}

type Scope = "defaults" | "user" | "project" | "system";
interface Layer {
  readonly scope: Scope;
  readonly path: string;
  readonly document: ClientConfigurationDocument;
  readonly fromWorkspace?: true;
}

interface QwenMcpView {
  readonly selected?: Layer;
  readonly exclusion?: Layer & { readonly rule: "allowed" | "excluded" };
}

const key = PRODUCT_IDENTITY.mcpServerKey;
const trustLevels = new Set(["TRUST_FOLDER", "TRUST_PARENT", "DO_NOT_TRUST"]);

export const qwenMcpWorkspacePath = (
  directory: string,
  platform: NodeJS.Platform,
): string =>
  (platform === "win32" ? win32 : posix).join(
    directory,
    ".qwen",
    "settings.json",
  );

const parseQwenTrust = (text: string): Record<string, unknown> => {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (
    errors.length > 0 ||
    !isRecord(value) ||
    Object.values(value).some(
      (level) => typeof level !== "string" || !trustLevels.has(level),
    )
  )
    throw new TypeError("Expected a map of folder trust rules");
  return value;
};

const qwenWorkspaceTrusted = async (
  settings: QwenMcpPaths,
  layers: readonly Layer[],
  directory: string,
  resources: ArtifactResourceScope | undefined,
): Promise<Result<boolean, ClientConfigurationFileError>> => {
  let enabled = false;
  for (const { document } of layers) {
    const security = document.document.security;
    const trust = isRecord(security) ? security.folderTrust : undefined;
    if (isRecord(trust) && typeof trust.enabled === "boolean")
      enabled = trust.enabled;
  }
  if (!enabled) return ok(true);
  const trust = await readConfigurationText(settings.trust, resources);
  if (!trust.ok) return trust;
  if (trust.value === undefined) return ok(false);
  const paths = settings.platform === "win32" ? win32 : posix;
  const variants = async (path: string) =>
    new Set([
      paths.resolve(path),
      await realpath(path).then(
        (resolved) => paths.normalize(resolved),
        () => paths.resolve(path),
      ),
    ]);
  try {
    const config = parseQwenTrust(trust.value);
    const locations = await variants(directory);
    let winningDepth = -1;
    let trusted = false;
    for (const [path, level] of Object.entries(config)) {
      const roots = await variants(
        level === "TRUST_PARENT" ? paths.dirname(path) : path,
      );
      for (const root of roots) {
        const depth = paths
          .relative(paths.parse(root).root, root)
          .split(paths.sep)
          .filter(Boolean).length;
        for (const location of locations) {
          const relative = paths.relative(root, location);
          if (
            relative === ".." ||
            relative.startsWith(`..${paths.sep}`) ||
            paths.isAbsolute(relative)
          )
            continue;
          if (
            depth > winningDepth ||
            (depth === winningDepth && level === "DO_NOT_TRUST")
          ) {
            trusted = level !== "DO_NOT_TRUST";
            winningDepth = depth;
          }
        }
      }
    }
    return ok(trusted);
  } catch (cause: unknown) {
    return err({
      kind: "malformed",
      path: settings.trust,
      detail: `Qwen Code folder trust could not be read from ${settings.trust}: ${errorMessage(cause)}`,
    });
  }
};

const serverPatternMatches = (pattern: unknown): boolean => {
  if (typeof pattern !== "string") return false;
  const expression = pattern
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*+/gu, ".*")
    .replaceAll("?", ".");
  return new RegExp(`^${expression}$`, "u").test(key);
};

const mcpServerPatterns = (
  { document }: Layer,
  rule: "allowed" | "excluded",
): readonly unknown[] | undefined => {
  const mcp = document.document.mcp;
  const patterns = isRecord(mcp) ? mcp[rule] : undefined;
  return Array.isArray(patterns) ? patterns : undefined;
};

const qwenMcpExclusion = (
  layers: readonly Layer[],
): QwenMcpView["exclusion"] => {
  const excluded = layers.findLast((layer) =>
    mcpServerPatterns(layer, "excluded")?.some(serverPatternMatches),
  );
  if (excluded !== undefined) return { ...excluded, rule: "excluded" };
  const allowlists = layers.filter(
    (layer) => mcpServerPatterns(layer, "allowed") !== undefined,
  );
  const allowlist = allowlists.at(-1);
  return allowlist === undefined ||
    allowlists.some((layer) =>
      mcpServerPatterns(layer, "allowed")?.some(serverPatternMatches),
    )
    ? undefined
    : { ...allowlist, rule: "allowed" };
};

const readQwenWorkspaceLayer = async (
  path: string,
  layers: readonly Layer[],
  platform: NodeJS.Platform,
  resources: ArtifactResourceScope | undefined,
): Promise<Result<Layer | undefined, ClientConfigurationFileError>> => {
  const pathKey = async (name: string) => {
    const canonical = await canonicalCallerPath(name);
    return platform === "win32" ? canonical.toLowerCase() : canonical;
  };
  try {
    const projectKey = await pathKey(path);
    const aliases = await Promise.all(
      layers.map(async (layer) => ({ layer, key: await pathKey(layer.path) })),
    );
    const alias = aliases.findLast(({ key }) => key === projectKey);
    if (alias !== undefined) return ok({ ...alias.layer, fromWorkspace: true });
  } catch (cause: unknown) {
    return err({
      kind: "unreadable",
      path,
      scope: "project",
      detail: `Qwen Code workspace settings identity could not be established at ${path}: ${errorMessage(cause)}.`,
    });
  }
  const project = await readConfigurationFile(path, "json", resources);
  if (!project.ok) return err({ ...project.error, scope: "project" });
  return ok(
    project.value === undefined
      ? undefined
      : {
          scope: "project",
          path,
          document: project.value,
          fromWorkspace: true,
        },
  );
};

export const readQwenMcpSettings = async (
  paths: QwenMcpPaths,
  userDocument: ClientConfigurationDocument | undefined,
  projectDirectory: string | undefined,
  resources: ArtifactResourceScope | undefined,
): Promise<Result<QwenMcpView, ClientConfigurationFileError>> => {
  const defaults = await readConfigurationFile(
    paths.defaults,
    "json",
    resources,
  );
  if (!defaults.ok) return defaults;
  const system = await readConfigurationFile(paths.system, "json", resources);
  if (!system.ok) return system;
  const layer = (
    scope: Scope,
    path: string,
    document: ClientConfigurationDocument | undefined,
  ): readonly Layer[] =>
    document === undefined ? [] : [{ scope, path, document }];
  const lower = [
    ...layer("defaults", paths.defaults, defaults.value),
    ...layer("user", paths.user, userDocument),
  ];
  const upper = layer("system", paths.system, system.value);
  const ordered = [...lower];
  if (projectDirectory !== undefined) {
    const workspace = await realpath(projectDirectory).catch(
      () => projectDirectory,
    );
    const home = await realpath(paths.home).catch(() => paths.home);
    const path = qwenMcpWorkspacePath(projectDirectory, paths.platform);
    if (workspace !== home) {
      const trusted = await qwenWorkspaceTrusted(
        paths,
        [...lower, ...upper],
        workspace,
        resources,
      );
      if (!trusted.ok) return trusted;
      if (trusted.value) {
        const project = await readQwenWorkspaceLayer(
          path,
          [...lower, ...upper],
          paths.platform,
          resources,
        );
        if (!project.ok) return project;
        if (project.value !== undefined) ordered.push(project.value);
      }
    }
  }
  ordered.push(...upper);
  const selected = ordered.findLast(
    ({ document }) => effectiveClientServer(document, key) !== undefined,
  );
  const exclusion = qwenMcpExclusion(ordered);
  return ok({
    ...(selected === undefined ? {} : { selected }),
    ...(exclusion === undefined ? {} : { exclusion }),
  });
};

export const qwenMcpRegistrationBlock = (
  view: QwenMcpView,
): string | undefined => {
  if (view.exclusion?.rule === "allowed")
    return `Qwen Code will not load ${key} because mcp.allowed does not include it. Add "${key}" to mcp.allowed in ${view.exclusion.path}, or ask the configuration owner to add it, then run npx rea-agents@latest setup --client qwen_code.`;
  if (view.exclusion !== undefined)
    return `Qwen Code mcp.excluded blocks ${key} in ${view.exclusion.path}. Ask the configuration owner to review the matching rule.`;
  const selected = view.selected;
  if (selected?.scope === "project")
    return `Qwen Code selects ${key} from ${selected.path}. Run qwen mcp list in the workspace to check its server approval.`;
  if (selected?.scope === "defaults")
    return `Qwen Code supplies ${key} through ${selected.path}. To change it, ask the configuration owner to update the defaults or create a user override that retains the settings you need.`;
  if (selected?.scope === "system")
    return `Qwen Code selects ${key} from the system settings in ${selected.path}. Ask the configuration owner to change that registration.`;
  return undefined;
};
