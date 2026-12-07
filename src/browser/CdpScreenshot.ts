import type { ProgressReporter } from "../ports/ProgressReporter.js";
import type {
  CaptureWebScreenshotInput,
  WebScreenshot,
} from "../domain/webScreenshot.js";
import {
  createWebScreenshotArtifact,
  decodeCanonicalBase64,
} from "../domain/webScreenshot.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { compositeKey } from "../domain/unicodeCodePointOrder.js";
import { cdpOriginScopeRefusal } from "./CdpOriginScopeError.js";
import type { CdpFrameTree } from "./protocol/CdpFrameTree.js";
import {
  cdpRootDocument,
  unverifiedDocumentLimitation,
} from "./CdpTargetSession.js";
import {
  CdpTargetDocument,
  type CdpRootNavigation,
} from "./CdpTargetDocument.js";
import type { CdpEndpointDiscovery, CdpEndpointTarget } from "./CdpEndpoint.js";
import type { CdpConnection } from "./CdpConnection.js";
import { classifyCdpFrameUrl } from "./CdpCaptureDocuments.js";

import { CdpCaptureCompleteness } from "./CdpCaptureCompleteness.js";
import { readPngHeaderDimensions } from "../domain/pngHeader.js";
import {
  RegularFileCancelled,
  RegularFileCleanupFailure,
  regularFileCancellation,
  withOwnedRegularFile,
} from "../filesystem/OwnedRegularFile.js";
import type { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import {
  NonRegularFileReadError,
  RegularFileChangedError,
} from "../filesystem/RegularFile.js";
import { hashStableRegularFileDescriptor } from "../filesystem/StableFileHash.js";
import { fileUrlPath } from "./CdpFileScope.js";
import { FILE_PAGE_ORIGIN } from "../domain/browserObservation.js";

interface ScreenshotContext {
  readonly connection: CdpConnection;
  readonly sessionId: string | undefined;
  readonly discovery: CdpEndpointDiscovery;
  readonly target: CdpEndpointTarget;
  readonly input: CaptureWebScreenshotInput;
  readonly signal?: AbortSignal;
  readonly progress?: ProgressReporter;
}

const screenshotOperation = "capture_web_screenshot";

/**
 * Chromium renders a capture into one GPU texture, whose size is commonly
 * limited to 16,384 device pixels per side; taller full-page captures come
 * back blank or cut. Full-page clips stay within it and report the rest.
 */
const FULL_PAGE_MAX_DEVICE_PIXELS = 16_384;

/**
 * Captures of one target, in order. A viewport override belongs to the target,
 * not the session, so a capture runs only after the previous one on the same
 * target has cleared its override.
 */
const targetCaptures = new Map<string, Promise<void>>();

const waitForTurn = (previous: Promise<void>, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal === undefined) {
      void previous.then(resolve);
      return;
    }
    if (signal.aborted) {
      reject(cancelledBy(screenshotOperation, signal));
      return;
    }
    const abort = () => reject(cancelledBy(screenshotOperation, signal));
    signal.addEventListener("abort", abort, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    });
  });

/**
 * Capture the current viewport, or the whole page layout, without navigation
 * or evaluation. A caller-selected viewport is emulated for the capture only.
 */
export const captureCdpScreenshot = async (
  context: ScreenshotContext,
  /** Receives the owner of a page file whose close failed after hashing. */
  retainFailedClose?: (owner: OwnedFileHandle, path: string) => void,
): Promise<WebScreenshot> => {
  const key = compositeKey([context.input.cdp_endpoint, context.target.id]);
  const previous = targetCaptures.get(key) ?? Promise.resolve();
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => done);
  targetCaptures.set(key, tail);
  try {
    await waitForTurn(previous, context.signal);
    return await captureTargetScreenshot(context, retainFailedClose);
  } finally {
    release();
    if (targetCaptures.get(key) === tail) targetCaptures.delete(key);
  }
};

const captureTargetScreenshot = async (
  context: ScreenshotContext,
  retainFailedClose:
    | ((owner: OwnedFileHandle, path: string) => void)
    | undefined,
): Promise<WebScreenshot> => {
  const origins = new Set(context.input.allowed_origins);
  await context.progress?.report({
    phase: "browser_observation",
    completed: 1,
    total: 2,
    message: "Authorizing current screenshot frame",
  });
  await context.connection.send(
    "Page.enable",
    {},
    context.sessionId,
    context.signal,
  );
  const before = await context.connection.send(
    "Page.getFrameTree",
    {},
    context.sessionId,
    context.signal,
  );
  const beforeObservation = before.root.url;
  const beforeFacts = classifyCdpFrameUrl(beforeObservation, origins);
  if (
    beforeFacts.scope === "outside_policy" ||
    beforeFacts.scope === "unsupported"
  )
    throw cdpOriginScopeRefusal(screenshotOperation);
  if (beforeObservation.kind !== "observed")
    throw new BrowserObservationError(screenshotOperation, "protocol_error");
  const beforeUrl = beforeFacts.url;
  const selected = cdpRootDocument(before);
  if (
    beforeUrl === undefined ||
    beforeFacts.origin === null ||
    selected === undefined
  )
    throw new BrowserObservationError(screenshotOperation, "protocol_error");
  const navigation: ScreenshotNavigation = {
    document: CdpTargetDocument.watch(context, selected),
    urlChanged: false,
    leftScope: false,
    invalidIdentity: false,
    completeness: new CdpCaptureCompleteness(),
  };
  navigation.document.onNavigation((root) =>
    observeScreenshotNavigation(root, origins, navigation),
  );
  // A changed document comes first; scope applies to an unchanged one. The
  // visible URL moving within the document still invalidates the image.
  const assertCurrentDocument = () => {
    if (navigation.document.changed)
      throw new BrowserObservationError(screenshotOperation, "target_changed");
    if (navigation.leftScope) throw cdpOriginScopeRefusal(screenshotOperation);
    if (navigation.invalidIdentity)
      throw new BrowserObservationError(screenshotOperation, "protocol_error");
    if (navigation.urlChanged)
      throw new BrowserObservationError(screenshotOperation, "target_changed");
  };
  let screenshot: Awaited<ReturnType<typeof captureScreenshotImage>>;
  let page: FullPageClip | undefined;
  let after: CdpFrameTree;
  const emulated = context.input.viewport;
  let overridden = false;
  let overrideCleared = true;
  // Clearing the override after caller cancellation is still required.
  const clearOverride = async (): Promise<unknown> => {
    if (!overridden) return undefined;
    overridden = false;
    return context.connection
      .send("Emulation.clearDeviceMetricsOverride", {}, context.sessionId)
      .then(
        () => {
          overrideCleared = true;
          return undefined;
        },
        (cause: unknown) => cause ?? new Error("clear failed"),
      );
  };
  try {
    if (emulated !== undefined) {
      overrideCleared = false;
      overridden = true;
      await context.connection.send(
        "Emulation.setDeviceMetricsOverride",
        {
          width: emulated.width,
          height: emulated.height,
          deviceScaleFactor: emulated.device_scale_factor,
          mobile: false,
        },
        context.sessionId,
        context.signal,
      );
    }
    const viewport = await readScreenshotViewport(context);
    assertCurrentDocument();
    if (context.input.full_page) {
      page = fullPageClip(viewport);
      screenshot = await captureScreenshotImage(context, page.clip);
      if (!coversClip(screenshot, page.clip))
        throw new BrowserObservationError(
          screenshotOperation,
          "protocol_error",
          {
            detail: "The screenshot does not cover the requested page area.",
          },
        );
      if (page.cut) navigation.completeness.truncate("screenshot");
    } else screenshot = await captureScreenshotImage(context);
    assertCurrentDocument();
    const currentViewport = await readScreenshotViewport(context);
    assertCurrentDocument();
    // A capture beyond the viewport can itself change the viewport: headless
    // Chrome hides the page's scrollbars afterwards. The full-page clip is in
    // page coordinates, so only the document checks apply to it.
    if (page === undefined) assertSameViewport(viewport, currentViewport);
    if (page === undefined && !coversViewport(screenshot, currentViewport)) {
      // Refresh geometry before clipping, and reject a moving viewport rather
      // than capture a region that is no longer visible.
      screenshot = await captureScreenshotImage(context, currentViewport.clip);
      assertCurrentDocument();
      const recoveredViewport = await readScreenshotViewport(context);
      assertCurrentDocument();
      assertSameViewport(currentViewport, recoveredViewport);
      if (!coversViewport(screenshot, recoveredViewport))
        throw new BrowserObservationError(
          screenshotOperation,
          "protocol_error",
          {
            detail:
              "The screenshot does not cover the reported visual viewport.",
          },
        );
    }
    after = await context.connection.send(
      "Page.getFrameTree",
      {},
      context.sessionId,
      context.signal,
    );
  } catch (cause: unknown) {
    navigation.document.close();
    // A navigation can fail an in-flight screenshot or metrics read. Report
    // the proven document change first, keeping the command failure as its
    // cause, while preserving caller cancellation.
    const failure =
      navigation.document.changed &&
      context.signal?.aborted !== true &&
      !(cause instanceof AnalysisCancelledError) &&
      !(cause instanceof AnalysisError && cause.userCategory === "cancelled")
        ? new BrowserObservationError(screenshotOperation, "target_changed", {
            cause,
          })
        : cause;
    const clearFailure = await clearOverride();
    if (clearFailure === undefined) throw failure;
    // Keep the failed clear beside the capture failure: the page still has
    // the emulated size.
    const primary =
      failure instanceof AnalysisError
        ? failure
        : new BrowserObservationError(screenshotOperation, "protocol_error", {
            cause: failure,
          });
    throw primary.retainSecondaryFailure(
      new BrowserObservationError(screenshotOperation, "cleanup_failed", {
        cause: clearFailure,
        detail: viewportOverrideNotCleared,
      }),
    );
  }
  navigation.document.close();
  await clearOverride();
  assertCurrentDocument();
  const final = cdpRootDocument(after);
  if (final === undefined)
    throw new BrowserObservationError(screenshotOperation, "protocol_error");
  const comparison = navigation.document.observeTree(after);
  if (comparison === "changed")
    throw new BrowserObservationError(screenshotOperation, "target_changed");
  const afterObservation = after.root.url;
  const afterFacts = classifyCdpFrameUrl(afterObservation, origins);
  if (
    afterFacts.scope === "outside_policy" ||
    afterFacts.scope === "unsupported"
  )
    throw cdpOriginScopeRefusal(screenshotOperation);
  if (afterObservation.kind !== "observed")
    throw new BrowserObservationError(screenshotOperation, "protocol_error");
  if (afterFacts.url === undefined || final.url !== selected.url)
    throw new BrowserObservationError(screenshotOperation, "target_changed");
  const unverified = navigation.document.unknown || comparison === "unknown";
  if (unverified) navigation.completeness.attachLimited("screenshot");
  await context.progress?.report({
    phase: "browser_observation",
    completed: 2,
    total: 2,
    message: "Screenshot capture complete",
    terminal: true,
  });
  const documentFile =
    beforeFacts.origin === FILE_PAGE_ORIGIN
      ? await hashDocumentFile(beforeUrl, context.signal, retainFailedClose)
      : undefined;
  return {
    browser: context.discovery.version,
    target: {
      target_id: context.target.id,
      url: beforeUrl,
      origin: beforeFacts.origin,
    },
    captured_at: new Date().toISOString(),
    viewport: screenshot.dimensions,
    artifact: createWebScreenshotArtifact(screenshot.bytes),
    ...(documentFile === undefined
      ? {}
      : {
          document_file: {
            path: documentFile.path,
            sha256: documentFile.sha256,
            bytes: documentFile.bytes,
          },
        }),
    settings: {
      full_page: context.input.full_page,
      viewport: emulated ?? null,
    },
    page:
      page === undefined
        ? null
        : {
            content: page.content,
            captured: { width: page.clip.width, height: page.clip.height },
          },
    completeness: navigation.completeness.snapshot(),
    limitations: [
      ...(unverified ? [unverifiedDocumentLimitation(selected)] : []),
      ...(page === undefined
        ? [
            "The screenshot contains the visible viewport, including on-screen content.",
            "REA does not scroll, evaluate JavaScript, or capture beyond the current viewport.",
          ]
        : [
            "The screenshot contains the page layout beyond the viewport as the browser renders it for one capture. REA does not scroll or evaluate JavaScript, so content loaded on scroll is missing and fixed-position elements appear once.",
            "Headless Chrome can hide the page's scrollbars after a capture beyond the viewport, so the layout of later captures can be wider than the first.",
            ...(page.cut
              ? [
                  `The page layout is ${page.content.width} x ${page.content.height} CSS pixels; the capture covers ${page.clip.width} x ${page.clip.height} from its top left, within ${FULL_PAGE_MAX_DEVICE_PIXELS} device pixels per side.`,
                ]
              : []),
          ]),
      ...(emulated === undefined
        ? []
        : [
            "The viewport override resizes the page layout during capture, and page scripts can observe the resize. Clearing it afterwards also clears any device metrics override set before the capture.",
          ]),
      ...(overrideCleared ? [] : [viewportOverrideNotCleared]),
      ...(documentFile === undefined
        ? []
        : [
            "The file digest describes REA's local filesystem at this path. The browser may use a different filesystem; it does not prove which bytes the browser loaded.",
            documentFileLimitation(documentFile),
          ]),
      ...(documentFile?.closeFailed === true
        ? [
            `Closing ${documentFile.path} failed after hashing; the browser provider keeps it and closes it again at shutdown.`,
          ]
        : []),
    ],
  };
};

interface DocumentFile {
  readonly path: string;
  readonly sha256: string | null;
  readonly bytes: number | null;
  /** Why the digest is null; never part of the result. */
  readonly missing?:
    | "unreadable"
    | "not_regular_file"
    | "changed"
    | "cancelled";
  /** The file's close failed and its owner was handed to the caller. */
  readonly closeFailed?: boolean;
}

const documentFileLimitation = (file: DocumentFile): string => {
  switch (file.missing) {
    case undefined:
      return "The page's file is hashed after capture; a change to the file between page load and hashing is not detected.";
    case "not_regular_file":
      return `${file.path} is not a regular file, so REA did not read it and the page's file has no digest.`;
    case "changed":
      return `${file.path} changed or was replaced while REA hashed it, so the page's file has no digest.`;
    case "cancelled":
      return "Hashing the page's file stopped at cancellation after the capture finished, so the page's file has no digest.";
    case "unreadable":
    default:
      return `REA could not read ${file.path} after capture, so the page's file has no digest.`;
  }
};

/**
 * Hash the REA-local companion file named by a `file:` page URL. The capture has already
 * succeeded, so a file REA cannot read, or cancellation while hashing, leaves
 * the digest null instead of discarding the screenshot. The file is opened
 * without blocking and read only if it is a regular file: a named pipe or
 * device would otherwise wait for a writer forever. A file that changes or
 * is replaced while it is read has no digest. A failed close keeps the
 * digest and hands the open owner to `retainFailedClose`.
 */
const hashDocumentFile = async (
  url: string,
  signal: AbortSignal | undefined,
  retainFailedClose:
    | ((owner: OwnedFileHandle, path: string) => void)
    | undefined,
): Promise<DocumentFile> => {
  const path = fileUrlPath(url);
  if (path === undefined)
    throw new BrowserObservationError(screenshotOperation, "protocol_error");
  const missing = (
    reason: NonNullable<DocumentFile["missing"]>,
    closeFailed = false,
  ): DocumentFile => ({
    path,
    sha256: null,
    bytes: null,
    missing: reason,
    ...(closeFailed ? { closeFailed } : {}),
  });
  // A call, so each check reads the signal again.
  const cancelled = () => signal?.aborted === true;
  if (cancelled()) return missing("cancelled");
  const hash = (
    source: Parameters<typeof hashStableRegularFileDescriptor>[0],
  ) =>
    // Reads to the admitted size, then checks that the descriptor and the
    // path still match what was opened.
    hashStableRegularFileDescriptor(source, path, {
      symlinks: "follow",
      ...(signal === undefined ? {} : { signal }),
    });
  try {
    // Admission opens without blocking and accepts only a regular file.
    const { sha256, bytes } = await withOwnedRegularFile(
      path,
      {
        ...(signal === undefined ? {} : { signal }),
        ...(retainFailedClose === undefined
          ? {}
          : { retainFailedClose: (owner) => retainFailedClose(owner, path) }),
      },
      hash,
    );
    return { path, sha256, bytes };
  } catch (cause: unknown) {
    const closeFailed = cause instanceof RegularFileCleanupFailure;
    if (
      (cause instanceof RegularFileCleanupFailure ||
        cause instanceof RegularFileCancelled) &&
      cause.outcome.kind === "completed"
    ) {
      const { sha256, bytes } = cause.outcome.value as {
        sha256: string;
        bytes: number;
      };
      return { path, sha256, bytes, ...(closeFailed ? { closeFailed } : {}) };
    }
    if (regularFileCancellation(cause) !== undefined || cancelled())
      return missing("cancelled", closeFailed);
    if (hasCause(cause, NonRegularFileReadError))
      return missing("not_regular_file", closeFailed);
    if (hasCause(cause, RegularFileChangedError))
      return missing("changed", closeFailed);
    return missing("unreadable", closeFailed);
  }
};

const hasCause = (
  error: unknown,
  type: abstract new (...args: never[]) => unknown,
): boolean => {
  for (let current = error, depth = 0; depth < 8; depth += 1) {
    if (current instanceof type) return true;
    if (!(current instanceof Error)) return false;
    current = current.cause;
  }
  return false;
};

const viewportOverrideNotCleared =
  "REA could not clear its viewport override; the page keeps the emulated size until another override replaces it or the target closes.";

/** Parse CSS clip geometry and device-pixel coverage at their owning boundary. */
const readScreenshotViewport = async (context: ScreenshotContext) => {
  const { visualViewport, cssVisualViewport, cssContentSize } =
    await context.connection.send(
      "Page.getLayoutMetrics",
      {},
      context.sessionId,
      context.signal,
    );
  const {
    pageX,
    pageY,
    clientWidth: width,
    clientHeight: height,
    scale,
  } = cssVisualViewport;
  const { clientWidth: pixelWidth, clientHeight: pixelHeight } = visualViewport;
  // Both viewports describe one page zoom; disagreement is incoherent geometry.
  if (visualViewport.scale !== scale)
    throw new BrowserObservationError(screenshotOperation, "protocol_error");
  // Keep ordinary surface captures, including their scrollbars and pixel
  // density. The visual viewport excludes scrollbars and supplies only a
  // lower bound on the expected image size, allowing subpixel rounding.
  const minimumWidth = Math.max(1, Math.floor(pixelWidth * scale));
  const minimumHeight = Math.max(1, Math.floor(pixelHeight * scale));
  if (
    !Number.isSafeInteger(minimumWidth) ||
    !Number.isSafeInteger(minimumHeight)
  )
    throw new BrowserObservationError(screenshotOperation, "protocol_error");
  return {
    clip: { x: pageX, y: pageY, width, height, scale },
    pixelWidth,
    pixelHeight,
    minimumWidth,
    minimumHeight,
    content: cssContentSize,
  };
};

interface FullPageClip {
  readonly clip: ScreenshotClip;
  readonly content: { readonly width: number; readonly height: number };
  readonly cut: boolean;
}

/**
 * The page's CSS content box, cut to what one capture can render. Device
 * pixels per CSS pixel come from the visual viewport, which already includes
 * the device scale factor and page zoom.
 */
const fullPageClip = (viewport: ScreenshotViewport): FullPageClip => {
  const content = viewport.content;
  if (content === undefined || content.width <= 0 || content.height <= 0)
    throw new BrowserObservationError(screenshotOperation, "protocol_error", {
      detail: "The browser did not report the page's content size.",
    });
  const devicePerCss = Math.max(
    viewport.minimumWidth / viewport.clip.width,
    viewport.minimumHeight / viewport.clip.height,
  );
  const maximumCss = Math.max(
    1,
    Math.floor(FULL_PAGE_MAX_DEVICE_PIXELS / devicePerCss),
  );
  const width = Math.min(content.width, maximumCss);
  const height = Math.min(content.height, maximumCss);
  return {
    clip: { x: content.x, y: content.y, width, height, scale: 1 },
    content: { width: content.width, height: content.height },
    cut: width < content.width || height < content.height,
  };
};

/**
 * A full-page image must keep the clip's proportions; an image short in
 * either direction means the browser stopped rendering part of the page.
 * One device pixel per side absorbs rounding.
 */
const coversClip = (
  image: Awaited<ReturnType<typeof captureScreenshotImage>>,
  clip: ScreenshotClip,
) =>
  image.dimensions.height + 1 >=
    Math.floor((clip.height * image.dimensions.width) / clip.width) &&
  image.dimensions.width + 1 >=
    Math.floor((clip.width * image.dimensions.height) / clip.height);

type ScreenshotViewport = Awaited<ReturnType<typeof readScreenshotViewport>>;

const coversViewport = (
  image: Awaited<ReturnType<typeof captureScreenshotImage>>,
  viewport: ScreenshotViewport,
) =>
  image.dimensions.width >= viewport.minimumWidth &&
  image.dimensions.height >= viewport.minimumHeight;

const assertSameViewport = (
  before: ScreenshotViewport,
  after: ScreenshotViewport,
): void => {
  if (
    before.clip.x !== after.clip.x ||
    before.clip.y !== after.clip.y ||
    before.clip.width !== after.clip.width ||
    before.clip.height !== after.clip.height ||
    before.clip.scale !== after.clip.scale ||
    before.pixelWidth !== after.pixelWidth ||
    before.pixelHeight !== after.pixelHeight
  )
    throw new BrowserObservationError(screenshotOperation, "target_changed", {
      detail: "The visual viewport changed during screenshot capture.",
    });
};

interface ScreenshotClip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

/** Decode every capture at the same boundary, including a clipped recovery. */
const captureScreenshotImage = async (
  context: ScreenshotContext,
  clip?: ScreenshotClip,
) => {
  const { data } = await context.connection.send(
    "Page.captureScreenshot",
    {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: clip !== undefined,
      ...(clip === undefined ? {} : { clip }),
    },
    context.sessionId,
    context.signal,
  );
  const screenshot = decodeScreenshot(data);
  if (screenshot === undefined)
    throw new BrowserObservationError(screenshotOperation, "protocol_error");
  return screenshot;
};

const decodeScreenshot = (
  encoded: string,
):
  | {
      readonly bytes: Buffer;
      readonly dimensions: { width: number; height: number };
    }
  | undefined => {
  const bytes = decodeCanonicalBase64(encoded);
  if (bytes === undefined) return undefined;
  const dimensions = readPngHeaderDimensions(bytes);
  return dimensions === undefined ? undefined : { bytes, dimensions };
};

interface ScreenshotNavigation {
  readonly document: CdpTargetDocument;
  urlChanged: boolean;
  leftScope: boolean;
  invalidIdentity: boolean;
  readonly completeness: CdpCaptureCompleteness;
}

/**
 * Any committed root navigation away from the selected document or URL
 * invalidates the image. The target session's document owner has already
 * classified the event and compared the document.
 */
const observeScreenshotNavigation = (
  navigation: CdpRootNavigation,
  origins: ReadonlySet<string>,
  state: ScreenshotNavigation,
): void => {
  if (navigation.kind === "unreadable_child") {
    state.completeness.exclude("screenshot", "invalid_protocol_value");
    return;
  }
  if (navigation.kind === "unidentified") {
    state.completeness.exclude("screenshot", "invalid_protocol_value");
    state.invalidIdentity = true;
    return;
  }
  if (navigation.comparison === "same") return;
  state.urlChanged = true;
  const observed = navigation.frame.url;
  const facts = classifyCdpFrameUrl(observed, origins);
  if (facts.scope === "outside_policy" || facts.scope === "unsupported")
    state.leftScope = true;
  if (observed.kind !== "observed") state.invalidIdentity = true;
};
