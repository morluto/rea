import { appendToMapList } from "../../domain/appendToMapList.js";
import {
  decodedSegment,
  segmentsOf,
} from "../../domain/analysisView/environmentStateRules.js";
import { bulkCollectionOf } from "../../domain/analysisView/environmentStateWriteAddress.js";
import { isPagingParameter } from "../../domain/analysisView/environmentStatePaging.js";
import { segmentRule } from "../../domain/analysisView/webNetworkRouteTemplates.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import type { BulkIds } from "./environmentCompareIds.js";
import type {
  EnvironmentManifest,
  EnvironmentManifestTool,
} from "./environmentSource.js";
import type { EnvironmentStateStore } from "./environmentStateStore.js";
import {
  environmentToolArguments,
  type EnvironmentToolDefinition,
} from "./environmentTools.js";

const FORMAT_RULES: ReadonlySet<string> = new Set([
  "numeric",
  "uuid",
  "hex",
  "iso-date",
]);

export interface ProbeRequest {
  readonly method: string;
  readonly path: string;
  readonly query: string | null;
  readonly body: JsonValue | undefined;
}

export interface ProbeToolCall {
  readonly tool: EnvironmentManifestTool;
  readonly args: Record<string, JsonValue>;
  readonly pathArguments: readonly string[];
  readonly pagingArguments: readonly string[];
  readonly ignoredQuery: readonly string[];
  readonly observedQuery: string | null;
}

const collectionAt = (
  tool: EnvironmentManifestTool,
  end: number,
  segments?: readonly string[],
): string => {
  const params = new Set(tool.params.map((param) => param.index));
  return `/${segmentsOf(tool.path_template)
    .slice(0, end)
    .map((segment, index) => {
      if (!params.has(index)) return segment;
      const value = segments?.[index];
      return value === undefined || value === ""
        ? "{}"
        : encodeURIComponent(decodedSegment(value));
    })
    .join("/")}`;
};

export const collectionScope = (
  tool: EnvironmentManifestTool,
  segments?: readonly string[],
): string => {
  const length = segmentsOf(tool.path_template).length;
  return collectionAt(
    tool,
    tool.params.some((param) => param.index === length - 1)
      ? length - 1
      : length,
    segments,
  );
};

export const bulkIds = (
  run: {
    readonly store: EnvironmentStateStore | undefined;
    readonly bodies: ReadonlySet<string>;
  },
  call: ProbeToolCall,
  segments: readonly string[],
): BulkIds | undefined => {
  const plan = run.store?.state.writes.get(call.tool.name);
  const target = plan?.target ?? null;
  const address = plan?.address;
  const body = probeArguments(call.tool, run.bodies).body;
  if (
    target === null ||
    address === undefined ||
    address.by === "action" ||
    body === undefined
  )
    return undefined;
  const scope = collectionAt(call.tool, segmentsOf(target).length, segments);
  return {
    body,
    address,
    idField: run.store?.type(target)?.id_field ?? "",
    scope: `/${bulkCollectionOf(target, scope.slice(1).split("/"), (text) => text).join("/")}`,
  };
};

export const parameterScopes = (
  tool: EnvironmentManifestTool,
  segments?: readonly string[],
): ReadonlyMap<number, string> =>
  new Map(
    tool.params.map((param) => [
      param.index,
      collectionAt(tool, param.index, segments),
    ]),
  );

export const literalPositions = (
  tool: EnvironmentManifestTool,
): ReadonlySet<number> => {
  const params = new Set(tool.params.map((param) => param.index));
  return new Set(
    tool.path_template
      .slice(1)
      .split("/")
      .flatMap((_, index) => (params.has(index) ? [] : [index])),
  );
};

interface Fit {
  readonly tool: EnvironmentManifestTool;
  readonly literals: number;
}

const fitOf = (
  tool: EnvironmentManifestTool,
  segments: readonly string[],
): Fit | undefined => {
  const template = tool.path_template.slice(1).split("/");
  if (template.length !== segments.length) return undefined;
  const params = new Map(tool.params.map((param) => [param.index, param]));
  let literals = 0;
  for (const [index, part] of template.entries()) {
    const segment = segments[index]!;
    const param = params.get(index);
    if (param === undefined) {
      if (part !== segment && part !== decodedSegment(segment))
        return undefined;
      literals += 1;
    } else if (
      FORMAT_RULES.has(param.rule) &&
      segmentRule(decodedSegment(segment)) !== param.rule
    )
      return undefined;
    else if (segment === "") return undefined;
  }
  return { tool, literals };
};

export const probeArguments = (
  tool: EnvironmentManifestTool,
  bodies: ReadonlySet<string>,
) => environmentToolArguments(tool, bodies.has(tool.name) ? true : undefined);

export const bodyTools = (
  definitions: readonly EnvironmentToolDefinition[],
): Set<string> =>
  new Set(
    definitions.flatMap((definition) =>
      Object.hasOwn(
        definition.inputSchema.properties,
        environmentToolArguments(definition.tool, true).body!,
      )
        ? [definition.name]
        : [],
    ),
  );

export const matchProbeRequest = (
  manifest: EnvironmentManifest,
  request: ProbeRequest,
  bodies: ReadonlySet<string> = new Set(),
): ProbeToolCall | undefined => {
  const segments = request.path.slice(1).split("/");
  let best: Fit | undefined;
  for (const tool of manifest.tools) {
    if (tool.method !== request.method) continue;
    const fit = fitOf(tool, segments);
    if (
      fit !== undefined &&
      (best === undefined || fit.literals > best.literals)
    )
      best = fit;
  }
  if (best === undefined) return undefined;
  const { tool } = best;
  const names = probeArguments(tool, bodies);
  const args = new Map<string, JsonValue>();
  const pathArguments: string[] = [];
  for (const param of tool.params) {
    const name = names.path.get(param.name) ?? param.name;
    args.set(name, segments[param.index]!);
    pathArguments.push(name);
  }
  const ignoredQuery: string[] = [];
  const pagingArguments: string[] = [];
  const queryValues = new Map<string, string[]>();
  if (request.query !== null)
    for (const [key, value] of new URLSearchParams(request.query.slice(1))) {
      const name = names.query.get(key);
      if (name === undefined) ignoredQuery.push(key);
      else {
        appendToMapList(queryValues, name, value);
        if (isPagingParameter(key)) pagingArguments.push(name);
      }
    }
  for (const [name, values] of queryValues)
    args.set(name, values.length === 1 ? values[0]! : values);
  if (names.body !== undefined && request.body !== undefined)
    args.set(names.body, request.body);
  return {
    tool,
    args: Object.fromEntries(args),
    pathArguments,
    pagingArguments,
    ignoredQuery,
    observedQuery: request.query,
  };
};
