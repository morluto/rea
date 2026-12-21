import { addAbortListener } from "node:events";
import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import { sanitizeBrowserUrl } from "../domain/browserObservation.js";
import { isAbortOf } from "../process/SignalAbort.js";
import { err, ok, type Result } from "../domain/result.js";

export type HopperUrlRefusal =
  | "invalid_url"
  | "non_https"
  | "credentials"
  | "redirect_without_location"
  | "redirect_limit"
  | "redirect_cross_origin";

export type HopperDownloadFailure = { readonly url: string } & (
  | {
      readonly kind: "http_status";
      readonly httpStatus?: number;
    }
  | {
      readonly kind: "timeout";
      readonly limit: "stalled" | "deadline";
      readonly timeoutMs: number;
      readonly receivedBytes: number;
    }
  | { readonly kind: "network"; readonly detail: string }
  | { readonly kind: "response_too_large"; readonly maxBytes: number }
  | { readonly kind: "url_refused"; readonly refusal: HopperUrlRefusal }
);

export type HopperDownload = Result<Uint8Array, HopperDownloadFailure>;

export type HopperVendorRequest = "release_feed" | "package" | "public_key";

export type HopperRequestFailure = HopperDownloadFailure & {
  readonly request: HopperVendorRequest;
};

export const HOPPER_DOWNLOAD_BYTES = 100_000_000;

const HOPPER_DOWNLOAD_STALL_MS = 30_000;

const HOPPER_DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

/** Small release feed and key requests must not use the package bounds. */
export const HOPPER_METADATA_TIMEOUT_MS = 10_000;

export const downloadHopperPackage = async (
  url: string,
  options: {
    readonly signal?: AbortSignal;
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
  } = {},
): Promise<HopperDownload> => {
  const timeoutMs = options.timeoutMs ?? HOPPER_DOWNLOAD_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > HOPPER_DOWNLOAD_TIMEOUT_MS
  )
    throw new RangeError("Invalid Hopper response time budget");
  const maxBytes = options.maxBytes ?? HOPPER_DOWNLOAD_BYTES;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > HOPPER_DOWNLOAD_BYTES
  )
    throw new RangeError("Invalid Hopper response byte budget");
  const reported = sanitizeBrowserUrl(url).url;
  let receivedBytes = 0;
  let expired:
    | {
        readonly limit: "stalled" | "deadline";
        readonly timeoutMs: number;
        readonly receivedBytes: number;
      }
    | undefined;
  const deadline = new AbortController();
  const expire = (limit: "stalled" | "deadline", limitMs: number) => {
    expired ??= { limit, timeoutMs: limitMs, receivedBytes };
    deadline.abort(OwnerCancellation.deadlineElapsed);
  };
  const overall = setTimeout(() => {
    expire("deadline", timeoutMs);
  }, timeoutMs);
  let stall: NodeJS.Timeout | undefined;
  const progressed = (bytes: number) => {
    receivedBytes = bytes;
    if (HOPPER_DOWNLOAD_STALL_MS >= timeoutMs) return;
    clearTimeout(stall);
    stall = setTimeout(() => {
      expire("stalled", HOPPER_DOWNLOAD_STALL_MS);
    }, HOPPER_DOWNLOAD_STALL_MS);
  };
  const selectedSignal =
    options.signal === undefined
      ? deadline.signal
      : AbortSignal.any([options.signal, deadline.signal]);
  const transport = new AbortController();
  const transportReason = {};
  const cancelTransport = () => transport.abort(transportReason);
  const abortSubscription = selectedSignal.aborted
    ? (cancelTransport(), undefined)
    : addAbortListener(selectedSignal, cancelTransport);
  try {
    progressed(0);
    return await readHopperResponse(url, reported, {
      signal: transport.signal,
      maxBytes,
      progressed,
    });
  } catch (observed: unknown) {
    const cause = isAbortOf(observed, transport.signal)
      ? selectedSignal.reason
      : observed;
    if (isAbortOf(cause, options.signal)) throw cause;
    if (expired !== undefined && isAbortOf(cause, deadline.signal))
      return err({ url: reported, kind: "timeout", ...expired });
    if (cause instanceof TypeError)
      return err({
        url: reported,
        kind: "network",
        detail: networkDetail(cause),
      });
    throw cause;
  } finally {
    abortSubscription?.[Symbol.dispose]();
    clearTimeout(overall);
    clearTimeout(stall);
  }
};

const readHopperResponse = async (
  requested: string,
  url: string,
  {
    signal,
    maxBytes,
    progressed,
  }: {
    readonly signal: AbortSignal;
    readonly maxBytes: number;
    readonly progressed: (receivedBytes: number) => void;
  },
): Promise<HopperDownload> => {
  const fetched = await fetchHopperResponse(requested, signal);
  if (!fetched.ok)
    return err({ url, kind: "url_refused", refusal: fetched.error });
  const response = fetched.value;
  if (!response.ok) {
    await releaseBody(response.body);
    return err(
      Number.isInteger(response.status) &&
        response.status >= 300 &&
        response.status <= 599
        ? { url, kind: "http_status", httpStatus: response.status }
        : { url, kind: "http_status" },
    );
  }
  const tooLarge = { url, kind: "response_too_large", maxBytes } as const;
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await releaseBody(response.body);
    return err(tooLarge);
  }
  if (response.body === null) return ok(new Uint8Array());
  progressed(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return ok(Buffer.concat(chunks, bytes));
      if (chunk.value.byteLength > maxBytes - bytes) {
        await releaseBody(reader);
        return err(tooLarge);
      }
      chunks.push(chunk.value);
      bytes += chunk.value.byteLength;
      if (chunk.value.byteLength > 0) progressed(bytes);
    }
  } finally {
    reader.releaseLock();
  }
};

/**
 * Release a body REA will not admit. A stream that already failed (for example
 * a truncated error body) has nothing left to release, and its error must not
 * replace the response outcome that was already observed.
 */
const releaseBody = async (
  body: { cancel(): Promise<void> } | null,
): Promise<void> => {
  try {
    await body?.cancel();
  } catch (cause: unknown) {
    void cause;
  }
};

const networkDetail = (cause: TypeError): string => {
  const underlying = cause.cause instanceof Error ? cause.cause.message : "";
  return underlying === "" || underlying === cause.message
    ? cause.message
    : `${cause.message}: ${underlying}`;
};

const FETCH_REDIRECT_LIMIT = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const fetchHopperResponse = async (
  url: string,
  signal: AbortSignal,
): Promise<Result<Response, HopperUrlRefusal>> => {
  let selected: URL;
  try {
    selected = new URL(url);
  } catch {
    return err("invalid_url");
  }
  let requested = url;
  const expectedOrigin = selected.origin;
  for (let redirects = 0; ; redirects++) {
    if (selected.protocol !== "https:") return err("non_https");
    if (selected.username !== "" || selected.password !== "")
      return err("credentials");
    const response = await fetch(requested, {
      redirect: "manual",
      headers: { accept: "application/json", "user-agent": "rea-installer" },
      signal,
    });
    if (!REDIRECT_STATUSES.has(response.status)) return ok(response);
    const location = response.headers.get("location");
    await releaseBody(response.body);
    if (location === null) return err("redirect_without_location");
    if (redirects === FETCH_REDIRECT_LIMIT) return err("redirect_limit");
    let next: URL;
    try {
      next = new URL(location, selected);
    } catch {
      return err("invalid_url");
    }
    if (next.protocol !== "https:") return err("non_https");
    if (next.username !== "" || next.password !== "") return err("credentials");
    if (next.origin !== expectedOrigin) return err("redirect_cross_origin");
    if (!location.includes("#")) next.hash = selected.hash;
    selected = next;
    requested = next.href;
  }
};

const requestSubjects: Readonly<Record<HopperVendorRequest, string>> = {
  release_feed: "Hopper release feed",
  package: "Hopper package",
  public_key: "Hopper public key",
};

const refusals: Readonly<Record<HopperUrlRefusal, string>> = {
  invalid_url: "a request or redirect URL was not a valid absolute URL",
  non_https: "a request or redirect URL did not use HTTPS",
  credentials: "a request or redirect URL contained credentials",
  redirect_without_location: "a redirect response omitted its Location",
  redirect_limit: `the response redirected more than ${FETCH_REDIRECT_LIMIT} times`,
  redirect_cross_origin: "a redirect response left the requested origin",
};

export const describeHopperRequestFailure = (
  failure: HopperRequestFailure,
): string => {
  const subject = `The official ${requestSubjects[failure.request]} request to ${failure.url}`;
  switch (failure.kind) {
    case "http_status":
      return failure.httpStatus === undefined
        ? `${subject} received an unsuccessful HTTP response without a valid status.`
        : `${subject} returned HTTP ${failure.httpStatus}.`;
    case "timeout":
      return failure.limit === "stalled"
        ? `${subject} stalled: no bytes arrived for ${failure.timeoutMs / 1000} seconds after ${failure.receivedBytes} bytes were received.`
        : `${subject} did not complete within ${failure.timeoutMs / 1000} seconds; ${failure.receivedBytes} bytes were received.`;
    case "network":
      return `${subject} failed with a network error (${failure.detail}).`;
    case "response_too_large":
      return `${subject} exceeded REA's ${failure.maxBytes}-byte response limit.`;
    case "url_refused":
      return `${subject} was refused because ${refusals[failure.refusal]}.`;
  }
};

export const hopperRequestRecovery = (
  failure: HopperDownloadFailure,
): string => {
  switch (failure.kind) {
    case "http_status": {
      const status = failure.httpStatus;
      if (status === 404 || status === 410)
        return "The vendor reports this file as missing, so an immediate retry is unlikely to help; check for a newer REA release, then retry.";
      if (
        status === 408 ||
        status === 429 ||
        (status !== undefined && status >= 500)
      )
        return "The vendor service reported a temporary failure; wait, then retry.";
      return "Check proxy, firewall or network policy for this request, then retry.";
    }
    case "timeout":
    case "network":
      return "Check network, DNS, proxy and TLS access to this URL, then retry.";
    case "response_too_large":
    case "url_refused":
      return "The vendor response did not meet REA's download limits; check for a newer REA release, then retry.";
  }
};
