import { access, lstat } from "node:fs/promises";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { join } from "node:path";
import { z } from "zod";
import { ghidraBridgeTransportSchema } from "../config/ghidraBridgeTransport.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { readWindowsPrivateRuntimeFile } from "../windows/WindowsPrivateRuntime.js";
import { err, ok, type Result } from "../domain/result.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
  assertArtifactReadActive,
  artifactFilePrimaryFacts,
  artifactFileCancellationCause,
  bindArtifactFileCleanup,
  withArtifactRegularFile,
  readArtifactFileChunks,
} from "../resources/index.js";
import { sameRegularFileState } from "../filesystem/RegularFile.js";
import {
  GhidraSessionError,
  bindGhidraSessionFailure,
} from "./GhidraSessionError.js";

/** Local bridge transports used by the current Ghidra session. */
export type GhidraTransportKind = z.infer<typeof ghidraBridgeTransportSchema>;

/**
 * The bridge transport a host supports: Windows has no Unix sockets the Java
 * bridge can share, so it uses the authenticated loopback TCP endpoint. This is
 * the single owner of that decision for the provider client and the client.
 */
export const defaultGhidraTransport = (
  platform: NodeJS.Platform,
): GhidraTransportKind =>
  platform === "win32" ? "authenticated-loopback-tcp" : "unix-socket";

/** Private runtime coordinate used to discover one bridge listener. */
export interface GhidraEndpoint {
  readonly transport: GhidraTransportKind;
  readonly path: string;
}

/**
 * Effective bridge transport for a host. Windows P0 serves only the
 * authenticated loopback bridge; a POSIX host keeps the current-user Unix
 * socket unless the environment selects loopback for a host that refuses
 * AF_UNIX.
 */
export const resolveGhidraTransport = (
  platform: NodeJS.Platform,
  configured: GhidraTransportKind | undefined,
): GhidraTransportKind =>
  platform === "win32"
    ? "authenticated-loopback-tcp"
    : (configured ?? "unix-socket");

/**
 * Analysis extensions load executable code into the Ghidra process and are
 * admitted only over the current-user Unix socket. Every other transport
 * withholds them, matching ReaGhidraBridge's refusal before it opens the
 * listener: committing an extension the transport cannot serve would abort the
 * whole session, not just the extension.
 */
export const transportAdmitsAnalysisExtensions = (
  transport: GhidraTransportKind,
): boolean => transport === "unix-socket";

/** Allocate an endpoint that fits the host's Unix sockaddr without moving the project. */
export const createGhidraEndpoint = async (
  runtimeRoot: string,
  transport: GhidraTransportKind,
  platform: NodeJS.Platform,
): Promise<{
  readonly endpoint: GhidraEndpoint;
  readonly socketRoot?: PrivateRuntimeRoot;
}> => {
  const path = join(
    runtimeRoot,
    transport === "unix-socket" ? "bridge.sock" : "bridge-endpoint.json",
  );
  // OpenJDK NIO reserves two bytes of sockaddr_un.sun_path, which has 104
  // bytes on macOS and 108 on Linux, even for ordinary pathname sockets.
  const maximumPathBytes = platform === "darwin" ? 102 : 106;
  if (
    transport !== "unix-socket" ||
    Buffer.byteLength(path, "utf8") <= maximumPathBytes
  )
    return { endpoint: { transport, path } };
  const socketRoot = await PrivateRuntimeRoot.create({
    parent: "/tmp",
    prefix: "rea-ghidra-socket-",
    platform,
  });
  return {
    endpoint: { transport, path: join(socketRoot.path, "s") },
    socketRoot,
  };
};

/** Exact Node connection target after endpoint discovery. */
export type GhidraConnectTarget =
  | { readonly path: string }
  | { readonly host: "127.0.0.1"; readonly port: number };

const tcpEndpointSchema = z.strictObject({
  host: z.literal("127.0.0.1"),
  port: z.number().int().min(1).max(65_535),
});
// ReaGhidraBridge.serveTcp publishes compact Gson JSON followed by one newline.
// Both fields are fixed ASCII, and the bound includes the longest legal port.
const MAX_TCP_ENDPOINT_BYTES = Buffer.byteLength(
  JSON.stringify({ host: "127.0.0.1", port: 65_535 }) + "\n",
);

/** Observe one endpoint under the same file owner as its startup and finalization. */
export const observeGhidraEndpoint = async (
  endpoint: GhidraEndpoint,
  options: {
    readonly signal?: AbortSignal;
    readonly resourceScope?: ArtifactResourceScope;
    /** The host whose endpoint file this reads; the running host unless a test selects one. */
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<Result<GhidraConnectTarget | null, GhidraSessionError>> => {
  const resources = options.resourceScope ?? new ArtifactResourceScope();
  const platform = options.platform ?? HOST_PLATFORM.platform;
  try {
    const target = await resources.run(async () => {
      assertArtifactReadActive(options.signal);
      if (endpoint.transport === "unix-socket") {
        await access(endpoint.path);
        assertArtifactReadActive(options.signal);
        return { path: endpoint.path };
      }
      if (platform === "win32") {
        const encoded = readWindowsPrivateRuntimeFile(
          endpoint.path,
          MAX_TCP_ENDPOINT_BYTES,
        );
        assertArtifactReadActive(options.signal);
        // Windows publishes in place. Its final newline commits the record;
        // native reads can observe a prefix while the writer still owns it.
        if (!encoded.endsWith("\n")) return null;
        return parseTcpEndpoint(endpoint, encoded);
      }
      return withArtifactRegularFile(
        endpoint.path,
        resources,
        options.signal,
        async ({ handle: file }) => {
          const initial = await file.stat({ bigint: true });
          assertArtifactReadActive(options.signal);
          if (initial.size > BigInt(MAX_TCP_ENDPOINT_BYTES))
            throw new ArtifactReaderFailure(
              "limit",
              `Ghidra endpoint record exceeds its compact publication bound (${initial.size} > ${MAX_TCP_ENDPOINT_BYTES} bytes)`,
            );
          const input = readArtifactFileChunks(file, {
            end: initial.size,
            signal: options.signal,
          });
          const chunks: Buffer[] = [];
          for await (const chunk of input) chunks.push(Buffer.from(chunk));
          const coverage = input.readCoverage();
          const after = await file.stat({ bigint: true });
          const named = await lstat(endpoint.path, { bigint: true }).catch(
            (cause: unknown) => {
              throw endpointFailure(
                endpoint,
                "Ghidra TCP endpoint changed during observation",
                cause,
              );
            },
          );
          if (
            coverage.kind !== "complete" ||
            coverage.bytes !== initial.size ||
            !sameRegularFileState(initial, after) ||
            !sameRegularFileState(initial, named)
          )
            throw endpointFailure(
              endpoint,
              "Ghidra TCP endpoint changed during observation",
            );
          assertArtifactReadActive(options.signal);
          return parseTcpEndpoint(
            endpoint,
            Buffer.concat(chunks).toString("utf8"),
          );
        },
      );
    });
    return ok(target);
  } catch (cause: unknown) {
    if (
      isMissing(cause) ||
      (platform === "win32" && isWindowsEndpointWriterBusy(cause))
    )
      return ok(null);
    return err(observationFailure(endpoint, cause));
  }
};

const parseTcpEndpoint = (
  endpoint: GhidraEndpoint,
  encoded: string,
): GhidraConnectTarget => {
  try {
    return tcpEndpointSchema.parse(JSON.parse(encoded));
  } catch (cause: unknown) {
    throw endpointFailure(endpoint, "Ghidra TCP endpoint is invalid", cause);
  }
};

const observationFailure = (
  endpoint: GhidraEndpoint,
  cause: unknown,
): GhidraSessionError => {
  const { cause: primary, origin } = artifactFilePrimaryFacts(cause);
  // Classify a bounded endpoint record without discarding its owned cleanup.
  const invalidRecord =
    endpoint.transport === "authenticated-loopback-tcp" &&
    origin === "owned-or-classified" &&
    primary instanceof ArtifactReaderFailure &&
    primary.reason === "limit";
  let failure =
    origin === "owned-or-classified" && primary instanceof GhidraSessionError
      ? primary
      : cause instanceof ArtifactReaderFailure && cause.reason === "cancelled"
        ? bindGhidraSessionFailure(() => ({
            transport: endpoint.transport,
            endpoint_path: endpoint.path,
          }))("cancelled", "Ghidra endpoint observation was cancelled", cause, {
            cancellation: { reason: artifactFileCancellationCause(cause) },
          })
        : endpointFailure(
            endpoint,
            invalidRecord
              ? "Ghidra TCP endpoint is invalid"
              : "Ghidra endpoint observation failed",
            cause,
          );
  if (cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined) {
    const cleanup = new ProviderCleanupError(
      "ghidra",
      cause.cleanup.resources,
      {
        reason: "Ghidra endpoint descriptor cleanup remains incomplete",
      },
      { cause },
    );
    bindArtifactFileCleanup(cause, cleanup);
    failure = failure.withCleanupFailure(cleanup);
  }
  return failure;
};

const endpointFailure = (
  endpoint: GhidraEndpoint,
  message: string,
  cause?: unknown,
): GhidraSessionError =>
  bindGhidraSessionFailure(() => ({
    transport: endpoint.transport,
    endpoint_path: endpoint.path,
  }))("start", message, cause);

const isMissing = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

const isWindowsEndpointWriterBusy = (cause: unknown): boolean =>
  cause instanceof Error && "win32Code" in cause && cause.win32Code === 32;
