import type { JsonValue } from "../../src/domain/jsonValue.js";
import type { CdpEvent } from "../../src/browser/CdpConnection.js";
import type { ServerResponse } from "node:http";
import type { PhaseGate } from "../support/lifecycleHarness.js";
export interface FakeCdpCommand {
  readonly id: number;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly sessionId?: string;
}

export interface FakeCdpBrowser {
  readonly endpoint: string;
  readonly browserWebSocketUrl: string;
  readonly allowedOrigin: string;
  readonly approvedPage: {
    readonly cdp_endpoint: string;
    readonly allowed_origins: string[];
    readonly target_id: string;
  };
  readonly commands: readonly FakeCdpCommand[];
  isListening(): boolean;
  activeConnectionCount(): number;
  openedConnectionCount(): number;
  emitRawMessage(message: string | Buffer): void;
  emitEvent(event: CdpEvent): void;
  closeActiveConnections(): void;
  readonly httpRequests: readonly {
    readonly url: string;
    readonly authorization: string | undefined;
    readonly cookie: string | undefined;
    readonly referer: string | undefined;
  }[];
  close(): Promise<void>;
}

export interface FakeOptions {
  readonly eventsBeforeReply?: readonly string[];
  readonly commandError?: (
    command: FakeCdpCommand,
  ) => { readonly code: number; readonly message: string } | undefined;
  readonly commandResult?: (
    command: FakeCdpCommand,
    origin: string,
    frameReads: number,
  ) => Readonly<Record<string, unknown>> | undefined;
  readonly scriptSource?: string;
  readonly commandEvents?: (
    command: FakeCdpCommand,
    origin: string,
  ) => readonly CdpEvent[] | undefined;
  readonly discoveryGate?: PhaseGate<string>;
  readonly handshakeGate?: PhaseGate<string>;
  readonly commandDelayMs?: (command: FakeCdpCommand) => number | undefined;
  readonly malformedDiscovery?: boolean;
  readonly oversizedDiscovery?: boolean;
  readonly invalidBrowserWebSocket?: boolean;
  readonly pageScopedVersionWebSocket?: boolean;
  readonly omitTargetWebSocket?: boolean;
  readonly additionalPageWithWebSocket?: boolean;
  readonly additionalPageWithoutWebSocket?: boolean;
  readonly additionalPageCount?: number;
  readonly additionalElectronPageCount?: number;
  readonly invalidAttachedSession?: boolean;
  readonly malformedMessageOnMethod?: string;
  readonly malformedEventOnMethod?: string;
  readonly malformedEventShapeOnMethod?: string;
  readonly closeOnMethod?: string;
  readonly hangOnMethod?: string;
  readonly hangOnCommand?: (command: FakeCdpCommand) => boolean;
  readonly unsupportedMethods?: readonly string[];
  readonly frameUrlAfterFirstRead?: string;
  readonly navigateDuringCaptureUrl?: string;
  readonly navigateDuringScreenshotUrl?: string;
  readonly extraCollections?: boolean;
  readonly indexedDbDateKeys?: boolean;
  readonly foreignSessionEvents?: boolean;
  readonly malformedRedirectResponse?: boolean;
  readonly unrelatedWorker?: boolean;
  readonly binaryWebSocketEvent?: boolean;
  readonly webSocketWithoutFrames?: boolean;
  readonly invalidBinaryWebSocketEvent?: boolean;
  readonly sourceMapBody?: string;
  readonly sourceMapReply?: (url: string, response: ServerResponse) => boolean;
  readonly hangSourceMap?: boolean;
  readonly sourceMapRedirect?: string;
  readonly sessionTimeline?:
    | "same_origin"
    | "outside_policy"
    | "target_detached"
    | "target_crashed";
  readonly closeAfterMethod?: string;
  readonly sensitiveShapes?: boolean;
  readonly nullConsoleArgument?: boolean;
  readonly webMcpTools?: boolean;
  readonly webMcpStackTrace?: (origin: string) => JsonValue | undefined;
  readonly webMcpConsequential?: JsonValue;
  /** Primary tool's annotations payload; own-property presence selects it so explicit null reaches the provider. */
  readonly webMcpAnnotations?: JsonValue;
  readonly webMcpFrameCount?: number;
  readonly webMcpChildLeavesScope?: boolean;
  readonly electronFileUrl?: string;
  readonly omitElectronTargetAttachmentState?: boolean;
  readonly duplicateElectronInventory?: boolean;
  readonly electronInventoryCount?: number;
  readonly urlShapedAllowedTitle?:
    | boolean
    | "host-path"
    | "root-relative"
    | "prefixed";
}
