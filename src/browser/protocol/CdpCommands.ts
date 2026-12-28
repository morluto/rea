import { isSafeNonNegativeInteger } from "../../domain/safeNonNegativeInteger.js";
import type { CDPSession } from "playwright-core";
import { z } from "zod";

import { BrowserObservationError } from "../../domain/browserObservationError.js";
import { cdpResourceColumnSchema } from "../../domain/cdpObservationSchemas.js";
import type { BrowserObservationOperation } from "../../domain/browserObservationErrors.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  cdpFrameTreeReplySchema,
  cdpResourceTreeReplySchema,
} from "./CdpFrameTree.js";

declare const protocolSend: CDPSession["send"];

export type CdpProtocolMethod = Parameters<CDPSession["send"]>[0];

const acknowledgement = z.object({});

const coverageOffset = z.int().min(0);
const nodeId = z.int().min(1);
const positive = z.number().positive();

const layoutMetricsReply = z.object({
  visualViewport: z.object({
    clientWidth: positive,
    clientHeight: positive,
    scale: positive,
  }),
  cssVisualViewport: z.object({
    pageX: z.number(),
    pageY: z.number(),
    clientWidth: positive,
    clientHeight: positive,
    scale: positive,
  }),
});

const eventListenersReply = z.object({
  listeners: z.array(
    z.object({
      type: z.string(),
      useCapture: z.boolean(),
      passive: z.boolean(),
      once: z.boolean(),
      scriptId: z.string(),
      lineNumber: z.int().min(0),
      columnNumber: cdpResourceColumnSchema,
    }),
  ),
});

const preciseCoverageReply = z.object({
  timestamp: z.number().min(0),
  result: z.array(
    z.object({
      scriptId: z.string().min(1),
      url: z.string(),
      functions: z.array(
        z.object({
          functionName: z.string(),
          isBlockCoverage: z.boolean(),
          ranges: z.array(
            z.object({
              startOffset: coverageOffset,
              endOffset: coverageOffset,
              count: coverageOffset,
            }),
          ),
        }),
      ),
    }),
  ),
});

const browserVersionReply = z.object({
  protocolVersion: z.string().min(1),
  product: z.string().min(1),
  revision: z.string(),
  userAgent: z.string(),
  jsVersion: z.string(),
});

const inventory = z.array(z.unknown());

const indexedDbVersion = z
  .unknown()
  .transform((value) => (isSafeNonNegativeInteger(value) ? value : undefined))
  .optional();

const CDP_COMMAND_REPLIES = {
  "DOM.describeNode": z.object({
    node: z.object({
      backendNodeId: nodeId,
      nodeName: z.string(),
      nodeType: z.int(),
      isSVG: z.boolean().optional(),
    }),
  }),
  "CSS.enable": acknowledgement,
  "CSS.disable": acknowledgement,
  "CSS.getComputedStyleForNode": z.object({
    computedStyle: z.array(z.object({ name: z.string(), value: z.string() })),
  }),
  "DOM.disable": acknowledgement,
  "DOM.enable": acknowledgement,
  "DOM.getDocument": z.object({ root: z.object({ nodeId }) }),
  "DOM.querySelector": z.object({ nodeId: z.int().min(0) }),
  "DOM.resolveNode": z.object({
    object: z.object({ objectId: z.string().min(1) }),
  }),
  "DOMDebugger.getEventListeners": eventListenersReply,
  "Accessibility.getFullAXTree": z.object({ nodes: inventory }),
  "Browser.close": acknowledgement,
  "Browser.getVersion": browserVersionReply,
  "Browser.getWindowForTarget": z.object({ windowId: z.int() }),
  "Browser.setContentsSize": acknowledgement,
  "CacheStorage.requestCacheNames": z.object({ caches: inventory }),
  "CacheStorage.requestCachedResponse": z.object({
    response: z.object({ body: z.string() }),
  }),
  "CacheStorage.requestEntries": z.object({
    cacheDataEntries: inventory,
    returnCount: z.int().min(0),
  }),
  "DOMSnapshot.captureSnapshot": z.object({
    documents: inventory.min(1),
    strings: inventory,
  }),
  "DOMStorage.getDOMStorageItems": z.object({ entries: inventory }),
  "Debugger.disable": acknowledgement,
  "Debugger.enable": acknowledgement,
  "Debugger.evaluateOnCallFrame": z.object({
    result: z.looseObject({}),
    exceptionDetails: z.unknown().optional(),
  }),
  "Debugger.getScriptSource": z.object({ scriptSource: z.string() }),
  "Debugger.resume": acknowledgement,
  "Debugger.setBreakpointByUrl": z.object({ breakpointId: z.string() }),
  "Emulation.clearDeviceMetricsOverride": acknowledgement,
  "Emulation.setDeviceMetricsOverride": acknowledgement,
  "Emulation.setPageScaleFactor": acknowledgement,
  "Emulation.setEmulatedMedia": acknowledgement,
  "Emulation.setFocusEmulationEnabled": acknowledgement,
  "Emulation.setLocaleOverride": acknowledgement,
  "Emulation.setTimezoneOverride": acknowledgement,
  "IndexedDB.requestData": z.object({
    objectStoreDataEntries: inventory,
    hasMore: z.boolean(),
  }),
  "IndexedDB.requestDatabase": z.object({
    databaseWithObjectStores: z.object({
      name: z.string(),
      version: indexedDbVersion,
      objectStores: inventory,
    }),
  }),
  "IndexedDB.requestDatabaseNames": z.object({ databaseNames: inventory }),
  "Network.disable": acknowledgement,
  "Network.enable": acknowledgement,
  "Network.getCookies": z.object({ cookies: inventory }),
  "Network.getResponseBody": z.object({
    body: z.string(),
    base64Encoded: z.boolean(),
  }),
  "Page.addScriptToEvaluateOnNewDocument": z.object({
    identifier: z.string(),
  }),
  "Page.createIsolatedWorld": z.object({ executionContextId: z.int() }),
  "Page.disable": acknowledgement,
  "Page.enable": acknowledgement,
  "Page.captureScreenshot": z.object({ data: z.string() }),
  "Page.getFrameTree": cdpFrameTreeReplySchema,
  "Page.getLayoutMetrics": layoutMetricsReply,
  "Page.getResourceTree": cdpResourceTreeReplySchema,
  "Page.navigate": z.object({
    frameId: z.string().min(1),
    loaderId: z.string().min(1).optional(),
    errorText: z.string().optional(),
  }),
  "Page.reload": acknowledgement,
  "Page.removeScriptToEvaluateOnNewDocument": acknowledgement,
  "Page.setLifecycleEventsEnabled": acknowledgement,
  "Page.stopLoading": acknowledgement,
  "Performance.disable": acknowledgement,
  "Performance.enable": acknowledgement,
  "Performance.getMetrics": z.object({
    metrics: z.array(z.object({ name: z.string(), value: z.number() })),
  }),
  "Profiler.disable": acknowledgement,
  "Profiler.enable": acknowledgement,
  "Profiler.startPreciseCoverage": z.object({ timestamp: z.number().min(0) }),
  "Profiler.stopPreciseCoverage": acknowledgement,
  "Profiler.takePreciseCoverage": preciseCoverageReply,
  "Runtime.disable": acknowledgement,
  "ServiceWorker.enable": acknowledgement,
  "ServiceWorker.disable": acknowledgement,
  "Runtime.enable": acknowledgement,
  "Runtime.evaluate": z.object({
    result: z.object({ type: z.string(), value: z.unknown().optional() }),
    exceptionDetails: z.unknown().optional(),
  }),
  "Runtime.releaseObjectGroup": acknowledgement,
  "Runtime.runIfWaitingForDebugger": acknowledgement,
  "Storage.getStorageKey": z.object({ storageKey: z.string() }),
  "Storage.getUsageAndQuota": z.object({
    usage: z.number(),
    quota: z.number(),
  }),
  "Target.activateTarget": acknowledgement,
  "Target.attachToTarget": z.object({ sessionId: z.string().min(1) }),
  "Target.closeTarget": z.object({ success: z.boolean() }),
  "Target.createTarget": z.object({ targetId: z.string().min(1) }),
  "Target.detachFromTarget": acknowledgement,
  "Target.getTargetInfo": z.object({
    targetInfo: z.object({ targetId: z.string() }),
  }),
  "Target.getTargets": z.object({ targetInfos: inventory }),
  "Target.sendMessageToTarget": acknowledgement,
  "Target.setAutoAttach": acknowledgement,
  "WebMCP.disable": acknowledgement,
  "WebMCP.enable": acknowledgement,
} as const satisfies { readonly [M in CdpProtocolMethod]?: z.ZodType };

export type CdpCommand = keyof typeof CDP_COMMAND_REPLIES;

export const isCdpCommand = (method: string): method is CdpCommand =>
  Object.hasOwn(CDP_COMMAND_REPLIES, method);

type DomainOf<C, Verb extends string> = C extends `${infer Domain}.${Verb}`
  ? Domain
  : never;

export type CdpDomainWith<Verb extends string> = DomainOf<CdpCommand, Verb>;

export type CdpDomainDisableCommand = Extract<CdpCommand, `${string}.disable`>;

export const cdpDomainDisableFor = (
  method: CdpCommand,
): CdpDomainDisableCommand | undefined => {
  if (!method.endsWith(".enable")) return undefined;
  const disable = `${method.slice(0, -".enable".length)}.disable` as const;
  return isCdpCommand(disable) ? disable : undefined;
};

export type CdpCommandParams<M extends CdpCommand> = NonNullable<
  Parameters<typeof protocolSend<M>>[1]
>;

export type CdpCommandResult<M extends CdpCommand> = z.output<
  (typeof CDP_COMMAND_REPLIES)[M]
>;

export interface CdpMalformedReplyFacts {
  readonly command: CdpCommand;
  /** RFC 6901 pointer to the first rejected member of `result`. */
  readonly pointer: string;
  readonly issue: string;
}

export class CdpMalformedReply extends BrowserObservationError {
  readonly command: CdpCommand;
  readonly pointer: string;

  constructor(
    operation: BrowserObservationOperation,
    facts: CdpMalformedReplyFacts,
  ) {
    super(operation, "protocol_error", {
      detail: `CDP ${facts.command} returned a malformed result at ${facts.pointer === "" ? "/" : facts.pointer}: ${facts.issue}`,
    });
    this.command = facts.command;
    this.pointer = facts.pointer;
  }
}

const jsonPointer = (path: readonly PropertyKey[]): string =>
  path
    .map(
      (segment) =>
        `/${String(segment).replaceAll("~", "~0").replaceAll("/", "~1")}`,
    )
    .join("");

export const parseCdpCommandResult = <M extends CdpCommand>(
  command: M,
  value: unknown,
): Result<CdpCommandResult<M>, CdpMalformedReplyFacts> => {
  if (!isCdpCommand(command))
    return err({
      command,
      pointer: "",
      issue: "No result schema is registered for this command.",
    });
  const schema: z.ZodType = CDP_COMMAND_REPLIES[command];
  const parsed = schema.safeParse(value) as z.ZodSafeParseResult<
    CdpCommandResult<M>
  >;
  if (parsed.success) return ok(parsed.data);
  const issue = parsed.error.issues[0];
  return err({
    command,
    pointer: jsonPointer(issue?.path ?? []),
    issue: issue?.message ?? "The result did not match its protocol schema.",
  });
};

export function assertCdpCommand(
  method: string,
  operation: BrowserObservationOperation,
): asserts method is CdpCommand {
  if (!isCdpCommand(method))
    throw new BrowserObservationError(operation, "protocol_error", {
      detail: `REA refused to send CDP command ${JSON.stringify(method)}: no result schema is registered for it.`,
    });
}

export const admitCdpReply = <M extends CdpCommand>(
  method: M,
  reply: unknown,
  operation: BrowserObservationOperation,
): CdpCommandResult<M> => {
  const parsed = parseCdpCommandResult(method, reply);
  if (!parsed.ok) throw new CdpMalformedReply(operation, parsed.error);
  return parsed.value;
};
