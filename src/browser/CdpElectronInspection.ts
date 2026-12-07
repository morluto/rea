import type { CdpContextFrameClaim } from "./CdpScriptContextFacts.js";
import type { AsarHeaderAdmission } from "../config/asarHeaderAdmission.js";
import { digestCanonicalValue } from "../domain/canonicalDigest.js";
import type { ProgressReporter } from "../ports/ProgressReporter.js";
import type {
  ElectronPageInspection,
  InspectElectronPageInput,
} from "../domain/javascript/electronObservation.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { cancelledBy } from "../domain/analysisErrorCore.js";
import type { CdpConnection, CdpReceivedEvent } from "./CdpConnection.js";
import type { CdpEndpointDiscovery, CdpEndpointTarget } from "./CdpEndpoint.js";
import { CdpCaptureCompleteness } from "./CdpCaptureCompleteness.js";
import { delayWithCancellation, cdpStringValue } from "./CdpCaptureValues.js";
import {
  CdpMalformedReply,
  type CdpCommandResult,
} from "./protocol/CdpCommands.js";
import {
  snapshotDocuments,
  type CdpFrameUrlObservation,
} from "./CdpCaptureDocuments.js";
import type { CdpFrameFacts } from "./CdpFrameIdentity.js";
import { cdpFrameEvent } from "./protocol/CdpEvents.js";
import {
  observedFrameUrl,
  type CdpFrameTree,
  type CdpFrameTreeNode,
} from "./protocol/CdpFrameTree.js";
import { snapshotDocumentNodes, snapshotNodeAt } from "./CdpSnapshotNodes.js";
import { cdpSnapshotString } from "./CdpSnapshotStrings.js";
import {
  ingestElectronScriptEvent,
  type ElectronScriptDraft,
  type ElectronScriptMetadataRetention,
} from "./CdpElectronScriptEvents.js";
import { captureElectronScripts } from "./CdpElectronScripts.js";
import { observeCdpFrameTargetCoverage } from "./CdpFrameTargetCoverage.js";
import {
  captureElectronWorkers,
  electronFrameSections,
} from "./CdpElectronWorkers.js";
import {
  authorizedElectronFile,
  type ElectronFileScope,
} from "./ElectronFileScope.js";
import {
  compareUnicodeCodePoints,
  compositeKey,
} from "../domain/unicodeCodePointOrder.js";

interface ElectronContext {
  readonly connection: CdpConnection;
  readonly sessionId: string | undefined;
  readonly discovery: CdpEndpointDiscovery;
  readonly target: CdpEndpointTarget;
  readonly input: InspectElectronPageInput;
  /** Header admission resolved by the provider's composition root. */
  readonly asarHeaderAdmission: AsarHeaderAdmission;
  /** The provider's own ASAR descriptor owner, retried at its shutdown. */
  readonly files: ElectronFileScope;
  readonly signal?: AbortSignal;
  readonly progress?: ProgressReporter;
}

interface ElectronInspectionState {
  readonly completeness: CdpCaptureCompleteness;
  readonly scripts: ElectronScriptDraft[];
  readonly scriptMetadataRetention: ElectronScriptMetadataRetention;
  readonly executionContextFrames: Map<string, CdpContextFrameClaim>;
  readonly frameGenerations: Map<string, number>;
  readonly frameParents: Map<string, string | null>;
  readonly frameDocuments: Map<string, ElectronFrameDocument>;
  readonly unknownDocumentFrames: Set<string>;
  readonly authorizedFrameGenerations: Set<string>;
  readonly excludedFrameGenerations: Set<string>;
  readonly scriptGenerations: WeakMap<ElectronScriptDraft, number>;
  readonly limitations: string[];
  /** Scripts parsed when script capture took its snapshot. */
  capturedScriptCount: number | undefined;
  mainFrameId: string | undefined;
  lastProvenMainDocument: ElectronFrameDocument | undefined;
  navigationDuringCapture: boolean;
}

interface ElectronFrameInventory {
  readonly frames: ElectronPageInspection["frames"];
  readonly parents: ReadonlyMap<string, string | null>;
  readonly excludedFrameIds: ReadonlySet<string>;
}

interface ElectronFrameRead extends ElectronFrameInventory {
  readonly main: ElectronPageInspection["frames"][number];
  readonly unprovenDocuments: ReadonlySet<string>;
  readonly generations: ReadonlyMap<string, number>;
}

interface ElectronFrameDocument {
  readonly url: string;
  readonly loaderId: string;
  readonly parentId: string | null;
}

/** Passively inspect one Electron file page from the selected CDP endpoint. */
export const inspectCdpElectronPage = async (
  context: ElectronContext,
): Promise<ElectronPageInspection> => {
  const state: ElectronInspectionState = {
    completeness: new CdpCaptureCompleteness(),
    scripts: [],
    capturedScriptCount: undefined,
    scriptMetadataRetention: { bytes: 2 },
    executionContextFrames: new Map(),
    frameGenerations: new Map(),
    frameParents: new Map(),
    frameDocuments: new Map(),
    unknownDocumentFrames: new Set(),
    authorizedFrameGenerations: new Set(),
    excludedFrameGenerations: new Set(),
    scriptGenerations: new WeakMap(),
    limitations: [
      ...(context.discovery.limitations ?? []),
      "Local file paths exposed by the selected CDP target are retained in the observation.",
      "REA does not evaluate renderer JavaScript, invoke Electron APIs, navigate, click, or close the page.",
      "Select include_script_sources to retain script contents.",
      "Script file_path is the admitted local-file URL or sourceURL label, not a verification that disk bytes supplied the runtime code. has_source_url retains CDP's sourceURL declaration flag; null or an omitted historical field is unknown.",
      "Known script frame identity is retained independently from frame_scope authorization. Unknown frame scope is attach-limited; scripts from known excluded document generations are omitted before source reads.",
      ...(context.target.attached === null
        ? [
            "CDP discovery could not establish the target's debugger attachment state.",
          ]
        : []),
    ],
    mainFrameId: undefined,
    lastProvenMainDocument: undefined,
    navigationDuringCapture: false,
  };
  const removeListener = context.connection.onEvent((event) => {
    if (event.sessionId !== context.sessionId) return;
    advanceFrameGeneration(event, state);
    const priorScripts = state.scripts.length;
    ingestElectronScriptEvent({
      event,
      scripts: state.scripts,
      executionContextFrames: state.executionContextFrames,
      completeness: state.completeness,
      retention: state.scriptMetadataRetention,
    });
    const script = state.scripts[priorScripts];
    if (script?.frameId != null)
      state.scriptGenerations.set(
        script,
        state.frameGenerations.get(script.frameId) ?? 0,
      );
  });
  try {
    return await runElectronInspection(
      context,
      state,
      new Date().toISOString(),
    );
  } finally {
    removeListener();
  }
};

const runElectronInspection = async (
  context: ElectronContext,
  state: ElectronInspectionState,
  startedAt: string,
): Promise<ElectronPageInspection> => {
  const initialRead = await authorizeInitialFrames(context, state);
  const { frames: initialFrames, main } = initialRead;
  if (
    !initialRead.unprovenDocuments.has(main.frame_id) &&
    unprovenFrameIds(initialRead, state).has(main.frame_id)
  )
    throw new BrowserObservationError(
      "inspect_electron_page",
      "target_changed",
    );
  state.mainFrameId = main.frame_id;
  state.lastProvenMainDocument = state.frameDocuments.get(main.frame_id);
  authorizeFrameGenerations(initialRead, state);
  await enableElectronCapture(context);
  await delayWithCancellation(
    context.input.observation_ms,
    "inspect_electron_page",
    context.signal,
  );
  // Current inventory owns structural content; script attribution retains
  // separately authorized generations observed during the whole window.
  const currentRead = await readCurrentFrames(
    context,
    state,
    state.completeness,
  );
  const frames = currentRead.frames;
  authorizeFrameGenerations(currentRead, state);
  if (
    frameInventoryIdentity(initialFrames) !== frameInventoryIdentity(frames)
  ) {
    state.limitations.push(
      "The frame inventory changed during observation. Returned frames describe the current inventory; retained script frame IDs can identify earlier authorized frames.",
    );
  }
  const captured = await captureElectronContent(context, state, frames);
  const finalFrames = await assertStableMainFrame(
    context,
    state,
    main.file_path,
  );
  if (frameInventoryIdentity(frames) !== frameInventoryIdentity(finalFrames)) {
    for (const section of ["frames", "scripts", "workers"] as const)
      state.completeness.attachLimited(section);
    state.limitations.push(
      "The frame inventory changed during content capture; frame membership and dependent attribution are incomplete.",
    );
  }
  await report(context.progress, 3, "Electron inspection complete");
  if (state.navigationDuringCapture)
    throw new BrowserObservationError(
      "inspect_electron_page",
      "target_changed",
    );
  // Scripts parsed after the snapshot were observed but not captured. Count
  // them after the last read, as web capture does, so the inventory reports
  // the omission instead of looking complete.
  const lateScripts =
    state.scripts.length - (state.capturedScriptCount ?? state.scripts.length);
  if (lateScripts > 0) state.completeness.drop("scripts", lateScripts);
  const scripts =
    lateScripts > 0
      ? { ...captured.scripts, total: captured.scripts.total + lateScripts }
      : captured.scripts;
  return {
    browser: context.discovery.version,
    target: {
      target_id: context.target.id,
      type: context.target.type,
      title: context.target.title,
      file_path: main.file_path,
      attached: context.target.attached,
    },
    capture_window: {
      started_at: startedAt,
      ended_at: new Date().toISOString(),
      observation_ms: context.input.observation_ms,
    },
    completeness: state.completeness.snapshot(),
    frames,
    ...captured,
    scripts,
    limitations: state.limitations,
  };
};

/** Sibling enumeration order is not a change to frame identity or ownership. */
const frameInventoryIdentity = (
  frames: ElectronPageInspection["frames"],
): string =>
  digestCanonicalValue(
    frames
      .map((frame) =>
        compositeKey([frame.frame_id, frame.parent_frame_id, frame.file_path]),
      )
      .sort(compareUnicodeCodePoints),
  );

/** Key a frame generation consistently for both authorization and capture. */
const frameGenerationKey = (frameId: string, generation: number): string =>
  compositeKey([frameId, generation]);

const authorizeFrameGenerations = (
  read: ElectronFrameRead,
  state: ElectronInspectionState,
): void => {
  const unproven = markUnstableFrameRead(read, state);
  // Never let a later authorization retroactively bless facts from an
  // unproven generation, including descendants of an unknown document.
  for (const id of unproven) {
    const generation = state.frameGenerations.get(id) ?? 0;
    if ((read.generations.get(id) ?? 0) === generation)
      state.frameGenerations.set(id, generation + 1);
  }
  for (const [id, parent] of read.parents)
    if (!unproven.has(id)) state.frameParents.set(id, parent);
  for (const frame of read.frames) {
    const generation = read.generations.get(frame.frame_id) ?? 0;
    if (unproven.has(frame.frame_id)) continue;
    state.authorizedFrameGenerations.add(
      frameGenerationKey(frame.frame_id, generation),
    );
  }
  for (const id of read.excludedFrameIds)
    if (!unproven.has(id))
      state.excludedFrameGenerations.add(
        frameGenerationKey(id, read.generations.get(id) ?? 0),
      );
};

/** A changed ancestor also invalidates descendants first discovered in this tree. */
const unprovenFrameIds = (
  read: ElectronFrameRead,
  state: ElectronInspectionState,
): Set<string> => {
  const children = new Map<string, string[]>();
  const unproven = new Set(read.unprovenDocuments);
  for (const [id, parent] of read.parents) {
    if (
      (read.generations.get(id) ?? 0) !== (state.frameGenerations.get(id) ?? 0)
    )
      unproven.add(id);
    if (parent === null) continue;
    if (!read.parents.has(parent)) unproven.add(id);
    const siblings = children.get(parent) ?? [];
    siblings.push(id);
    children.set(parent, siblings);
  }
  const pending = [...unproven];
  while (pending.length > 0) {
    const parent = pending.pop();
    if (parent === undefined) continue;
    for (const child of children.get(parent) ?? []) {
      if (unproven.has(child)) continue;
      unproven.add(child);
      pending.push(child);
    }
  }
  return unproven;
};

/** Lifecycle events invalidate future attribution, never earlier script facts. */
const advanceFrameGeneration = (
  event: CdpReceivedEvent,
  state: ElectronInspectionState,
): void => {
  const frame = cdpFrameEvent(event);
  if (frame === undefined) return;
  const { facts, url: observation } = frame;
  // A same-document event changes the cached identity, never its generation
  // or authority. Later full-frame replay must compare with that current URL.
  if (facts.kind === "within_document") {
    const id = facts.frameId;
    if (id === null) return;
    if (id === state.mainFrameId) state.navigationDuringCapture = true;
    const previous = state.frameDocuments.get(id);
    if (previous === undefined) return;
    const url = observedFrameUrl(observation);
    if (url === undefined || url === "") state.frameDocuments.delete(id);
    else state.frameDocuments.set(id, { ...previous, url });
    return;
  }
  if (facts.kind === "requested") return;
  const id = facts.frameId;
  if (id === null) return;
  const document =
    facts.kind === "navigated" ? frameDocument(facts, observation) : undefined;
  const previous = state.frameDocuments.get(id);
  if (
    document !== undefined &&
    previous !== undefined &&
    sameFrameDocument(document, previous) &&
    document.url === previous.url
  )
    return;
  invalidateFrameGenerations(id, state);
  // Event ancestry only invalidates future facts; it never authorizes a frame.
  const parent = facts.parentId;
  if (facts.parentRelation === "child" && parent !== null)
    state.frameParents.set(id, parent);
  else state.frameParents.delete(id);
  if (document !== undefined) retainFrameDocument(id, document, state);
};

/** A stable loader and parent identify the document independently of its URL. */
const sameFrameDocument = (
  left: ElectronFrameDocument,
  right: ElectronFrameDocument,
): boolean =>
  left.loaderId === right.loaderId && left.parentId === right.parentId;

/** URL observations can move without replacing the loader-owned document. */
const retainFrameDocument = (
  id: string,
  document: ElectronFrameDocument,
  state: ElectronInspectionState,
): void => {
  const previous =
    state.frameDocuments.get(id) ??
    (id === state.mainFrameId ? state.lastProvenMainDocument : undefined);
  if (
    previous !== undefined &&
    sameFrameDocument(previous, document) &&
    previous.url === document.url
  ) {
    state.frameDocuments.set(id, document);
    return;
  }
  if (
    id === state.mainFrameId &&
    previous !== undefined &&
    previous.url !== document.url
  )
    state.navigationDuringCapture = true;
  state.frameDocuments.set(id, document);
  if (id === state.mainFrameId) state.lastProvenMainDocument = document;
};

/** Tree and event observations invalidate the same document generation. */
const invalidateFrameGenerations = (
  id: string,
  state: ElectronInspectionState,
  identity: "changed" | "unproven" = "changed",
): void => {
  const pending = [id];
  const changed = new Set<string>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || changed.has(current)) continue;
    changed.add(current);
    if (identity === "changed" && current === state.mainFrameId)
      state.navigationDuringCapture = true;
    state.frameGenerations.set(
      current,
      (state.frameGenerations.get(current) ?? 0) + 1,
    );
    state.frameDocuments.delete(current);
    for (const [child, parent] of state.frameParents)
      if (parent === current) pending.push(child);
  }
};

/** Only a known URL and loader together can prove a duplicate document event. */
const frameDocument = (
  facts: CdpFrameFacts,
  observation: CdpFrameUrlObservation,
): ElectronFrameDocument | undefined => {
  const url = observedFrameUrl(observation);
  if (
    url === undefined ||
    url === "" ||
    facts.loaderId === undefined ||
    facts.loaderId === "" ||
    facts.loaderIssue !== null ||
    (facts.parentRelation !== "root" && facts.parentRelation !== "child")
  )
    return undefined;
  return { url, loaderId: facts.loaderId, parentId: facts.parentId };
};

/** Protocol identities are observations, separate from asynchronous file authorization. */
const seedFrameDocuments = (
  tree: CdpFrameTree,
  generations: ReadonlyMap<string, number>,
  documents: ReadonlyMap<string, ElectronFrameDocument>,
  state: ElectronInspectionState,
): Set<string> => {
  const unproven = new Set<string>();
  for (const { facts, url } of tree.frames) {
    const id = facts.frameId;
    const document = frameDocument(facts, url);
    if (
      id !== null &&
      document === undefined &&
      state.frameDocuments.get(id) === documents.get(id) &&
      (generations.get(id) ?? 0) === (state.frameGenerations.get(id) ?? 0)
    ) {
      unproven.add(id);
      state.unknownDocumentFrames.add(id);
      if (documents.has(id)) invalidateFrameGenerations(id, state, "unproven");
    }
    if (
      id !== null &&
      document !== undefined &&
      state.unknownDocumentFrames.has(id) &&
      state.frameDocuments.get(id) === documents.get(id) &&
      (generations.get(id) ?? 0) === (state.frameGenerations.get(id) ?? 0)
    ) {
      state.unknownDocumentFrames.delete(id);
      const previous =
        id === state.mainFrameId ? state.lastProvenMainDocument : undefined;
      const changed =
        previous !== undefined && !sameFrameDocument(previous, document);
      invalidateFrameGenerations(id, state, changed ? "changed" : "unproven");
      unproven.add(id);
      retainFrameDocument(id, document, state);
      continue;
    }
    if (
      id !== null &&
      document !== undefined &&
      // A same-document event can update identity without changing generation.
      // Do not overwrite that newer observation with this in-flight tree.
      state.frameDocuments.get(id) === documents.get(id) &&
      (generations.get(id) ?? 0) === (state.frameGenerations.get(id) ?? 0)
    ) {
      const previous =
        documents.get(id) ??
        (id === state.mainFrameId ? state.lastProvenMainDocument : undefined);
      if (previous !== undefined && !sameFrameDocument(previous, document))
        invalidateFrameGenerations(id, state);
      retainFrameDocument(id, document, state);
    }
  }
  return unproven;
};

const authorizeInitialFrames = async (
  context: ElectronContext,
  state: ElectronInspectionState,
): Promise<ElectronFrameRead> => {
  await report(context.progress, 1, "Authorizing Electron file frames");
  await context.connection.send(
    "Page.enable",
    {},
    context.sessionId,
    context.signal,
  );
  // Initial frames authorize attachment; the later inventory owns coverage.
  return await readCurrentFrames(context, state, new CdpCaptureCompleteness());
};

const readCurrentFrames = async (
  context: ElectronContext,
  state: ElectronInspectionState,
  completeness: CdpCaptureCompleteness,
): Promise<ElectronFrameRead> => {
  // Snapshot before the asynchronous protocol and filesystem boundaries.
  // A tree can only authorize the generations for which it was requested.
  const generations = new Map(state.frameGenerations);
  const documents = new Map(state.frameDocuments);
  const result = await context.connection.send(
    "Page.getFrameTree",
    {},
    context.sessionId,
    context.signal,
  );
  const unprovenDocuments = seedFrameDocuments(
    result,
    generations,
    documents,
    state,
  );
  const inventory = await captureFrames(
    result,
    completeness,
    context.asarHeaderAdmission,
    context.signal,
    context.files,
  );
  const main = selectedMainFrame(inventory, state.mainFrameId);
  return { ...inventory, main, generations, unprovenDocuments };
};

const markUnstableFrameRead = (
  read: ElectronFrameRead,
  state: ElectronInspectionState,
): Set<string> => {
  const unproven = unprovenFrameIds(read, state);
  if (unproven.size === 0) return unproven;
  for (const section of ["frames", "scripts", "workers"] as const)
    state.completeness.attachLimited(section);
  state.limitations.push(
    "A frame or its ancestry could not be verified across the tree read and local file checks; this read cannot authorize an unchecked document.",
  );
  return unproven;
};

const enableElectronCapture = async (
  context: ElectronContext,
): Promise<void> => {
  await context.connection.send(
    "Runtime.enable",
    {},
    context.sessionId,
    context.signal,
  );
  await context.connection.send(
    "Debugger.enable",
    {},
    context.sessionId,
    context.signal,
  );
};

const captureElectronContent = async (
  context: ElectronContext,
  state: ElectronInspectionState,
  frames: ElectronPageInspection["frames"],
): Promise<
  Pick<ElectronPageInspection, "dom" | "scripts" | "resources" | "workers">
> => {
  await report(context.progress, 2, "Capturing Electron structure");
  const frameIds = new Set(frames.map((frame) => frame.frame_id));
  await observeCdpFrameTargetCoverage(
    context,
    context.target.id,
    frameIds,
    state.completeness,
    state.limitations,
    electronFrameSections,
  );
  const resources = await captureResources(context, state.completeness);
  const dom = await captureDom(context, state.completeness);
  // Script capture snapshots this list before its first await.
  state.capturedScriptCount = state.scripts.length;
  const scripts = await captureElectronScripts({
    connection: context.connection,
    sessionId: context.sessionId,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    request: context.input,
    scripts: state.scripts,
    frameScopeForScript: (script) => {
      const generation = state.scriptGenerations.get(script);
      if (script.frameId !== null && generation !== undefined) {
        const key = frameGenerationKey(script.frameId, generation);
        if (state.excludedFrameGenerations.has(key))
          return { state: "excluded" };
        if (state.authorizedFrameGenerations.has(key))
          return { state: "authorized", frameId: script.frameId };
      }
      return { state: "unknown", frameId: script.frameId };
    },
    completeness: state.completeness,
    asarHeaderAdmission: context.asarHeaderAdmission,
    files: context.files,
  });
  const workers = await captureElectronWorkers({
    connection: context.connection,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    target: context.target,
    request: context.input,
    frameIds,
    completeness: state.completeness,
    limitations: state.limitations,
    asarHeaderAdmission: context.asarHeaderAdmission,
    files: context.files,
  });
  return { dom, scripts, resources, workers };
};

const assertStableMainFrame = async (
  context: ElectronContext,
  state: ElectronInspectionState,
  expectedPath: string,
): Promise<ElectronPageInspection["frames"]> => {
  const completeness = new CdpCaptureCompleteness();
  const read = await readCurrentFrames(context, state, completeness);
  const { frames, main, generations, unprovenDocuments } = read;
  if (
    main.file_path !== expectedPath ||
    state.navigationDuringCapture ||
    (state.mainFrameId !== undefined &&
      !unprovenDocuments.has(state.mainFrameId) &&
      (generations.get(state.mainFrameId) ?? 0) !==
        (state.frameGenerations.get(state.mainFrameId) ?? 0))
  )
    throw new BrowserObservationError(
      "inspect_electron_page",
      "target_changed",
    );
  markUnstableFrameRead(read, state);
  if (
    completeness
      .snapshot()
      .conditions.some((condition) => condition !== "complete_within_window")
  ) {
    for (const section of ["frames", "scripts", "workers"] as const)
      state.completeness.attachLimited(section);
    state.limitations.push(
      "The final frame inventory was incomplete; frame stability could not be fully verified.",
    );
  }
  return frames;
};

export const captureFrames = async (
  tree: CdpFrameTree,
  completeness: CdpCaptureCompleteness,
  asarHeaderAdmission: AsarHeaderAdmission,
  signal?: AbortSignal,
  files?: ElectronFileScope,
): Promise<ElectronFrameInventory> => {
  if (tree.omittedFrames)
    completeness.exclude("frames", "invalid_protocol_value", null);
  const frames: ElectronPageInspection["frames"] = [];
  const provedFrames = new Set<CdpFrameTreeNode>();
  const parents = new Map<string, string | null>();
  const excludedFrameIds = new Set<string>();
  for (const node of tree.frames) {
    throwIfElectronInspectionCancelled(signal);
    const { facts, enclosing } = node;
    const frameId = facts.frameId;
    const parentId = facts.parentId;
    // Only the enclosing tree root may omit its parent. Children must agree
    // with a structurally proved enclosing frame, independent of its file policy.
    // Malformed ancestry cannot grant proof to a frame or its descendants.
    const ancestryKnown =
      enclosing === undefined
        ? facts.parentRelation === "root"
        : facts.parentRelation === "child" &&
          parentId !== null &&
          provedFrames.has(enclosing) &&
          parentId === enclosing.facts.frameId;
    if (frameId === null || !ancestryKnown) {
      completeness.exclude("frames", "invalid_protocol_value");
      continue;
    }
    parents.set(frameId, parentId ?? null);
    provedFrames.add(node);
    const path = await authorizedElectronFile(
      node.url.kind === "missing" ? "" : node.url.scopeUrl,
      signal,
      "inspect_electron_page",
      asarHeaderAdmission,
      files,
    );
    if (path === undefined) {
      completeness.exclude("frames", "out_of_target_scope");
      excludedFrameIds.add(frameId);
      continue;
    }
    frames.push({
      frame_id: frameId,
      parent_frame_id: parentId ?? null,
      file_path: path,
    });
  }
  return { frames, parents, excludedFrameIds };
};

const captureResources = async (
  context: ElectronContext,
  completeness: CdpCaptureCompleteness,
): Promise<ElectronPageInspection["resources"]> => {
  const tree = await context.connection.send(
    "Page.getResourceTree",
    {},
    context.sessionId,
    context.signal,
  );
  if (tree.omittedResources)
    completeness.exclude("resources", "invalid_protocol_value", null);
  if (tree.malformedResources > 0)
    completeness.exclude(
      "resources",
      "invalid_protocol_value",
      tree.malformedResources,
    );
  const resources: ElectronPageInspection["resources"] = [];
  const seen = new Set<string>();
  for (const resource of tree.resources) {
    throwIfElectronInspectionCancelled(context.signal);
    const path = await authorizedElectronFile(
      resource.url ?? "",
      context.signal,
      "inspect_electron_page",
      context.asarHeaderAdmission,
      context.files,
    );
    if (path === undefined) {
      completeness.exclude("resources", "out_of_target_scope");
      continue;
    }
    const { contentSize } = resource;
    if (!contentSize.ok)
      completeness.exclude("resources", "invalid_protocol_value");
    const item = {
      file_path: path,
      type: resource.type ?? "Other",
      mime_type: resource.mimeType ?? "",
      content_size: contentSize.ok ? contentSize.value : null,
    };
    const resourceKey = `electron_resource_${digestCanonicalValue(item, "CDP capture")}`;
    if (seen.has(resourceKey)) continue;
    seen.add(resourceKey);
    resources.push({
      resource_key: resourceKey,
      ...item,
    });
  }
  return resources.sort((left, right) =>
    compareUnicodeCodePoints(left.resource_key, right.resource_key),
  );
};

const captureDom = async (
  context: ElectronContext,
  completeness: CdpCaptureCompleteness,
): Promise<ElectronPageInspection["dom"]> => {
  const nodeValueLengthUnit = "utf8-bytes";
  const invalid = (count: number | null) =>
    completeness.exclude("dom", "invalid_protocol_value", count);
  let result: CdpCommandResult<"DOMSnapshot.captureSnapshot">;
  try {
    result = await context.connection.send(
      "DOMSnapshot.captureSnapshot",
      { computedStyles: [], includePaintOrder: false, includeDOMRects: false },
      context.sessionId,
      context.signal,
    );
  } catch (cause: unknown) {
    // A malformed snapshot leaves the DOM unknown rather than empty.
    if (!(cause instanceof CdpMalformedReply)) throw cause;
    invalid(null);
    return {
      total_nodes: 0,
      node_value_length_unit: nodeValueLengthUnit,
      nodes: [],
    };
  }
  const strings = result.strings.map(cdpStringValue);
  const nodes: ElectronPageInspection["dom"]["nodes"] = [];
  let total = 0;
  for (const document of snapshotDocuments(result.documents, invalid)) {
    throwIfElectronInspectionCancelled(context.signal);
    const documentUrl = cdpSnapshotString(strings, document.documentURL);
    if (documentUrl === undefined) {
      invalid(1);
      continue;
    }
    if (
      (await authorizedElectronFile(
        documentUrl,
        context.signal,
        "inspect_electron_page",
        context.asarHeaderAdmission,
        context.files,
      )) === undefined
    ) {
      completeness.exclude("dom", "out_of_target_scope");
      continue;
    }
    // The shared snapshot owner validates the parallel node arrays.
    const documentNodes = snapshotDocumentNodes(document.nodes, strings);
    if (documentNodes === undefined) {
      invalid(1);
      continue;
    }
    if (documentNodes.excessAttributes > 0)
      invalid(documentNodes.excessAttributes);
    const baseIndex = total;
    total += documentNodes.nodeTypes.length;
    for (let index = 0; index < documentNodes.nodeTypes.length; index += 1) {
      const admitted = snapshotNodeAt(documentNodes, index);
      if (!admitted.ok) {
        invalid(1);
        continue;
      }
      const { nodeType, nodeName, nodeValue, parent, attributes } =
        admitted.value;
      nodes.push({
        index: baseIndex + index,
        parent_index: parent < 0 ? -1 : baseIndex + parent,
        node_type: nodeType,
        node_name: nodeName,
        node_value_length: Buffer.byteLength(nodeValue),
        attribute_names: attributes.map(([name]) => name),
      });
    }
  }
  return {
    total_nodes: total,
    node_value_length_unit: nodeValueLengthUnit,
    nodes,
  };
};

/** Every tree read must retain the selected root independently of its URL. */
const selectedMainFrame = (
  inventory: ElectronFrameInventory,
  selectedId: string | undefined,
): ElectronPageInspection["frames"][number] => {
  const main = inventory.frames[0];
  if (main === undefined || inventory.parents.get(main.frame_id) !== null)
    throw new BrowserObservationError(
      "inspect_electron_page",
      "target_not_allowed",
    );
  if (selectedId !== undefined && main.frame_id !== selectedId)
    throw new BrowserObservationError(
      "inspect_electron_page",
      "target_changed",
    );
  return main;
};

const throwIfElectronInspectionCancelled = (signal?: AbortSignal): void => {
  if (signal?.aborted === true)
    throw cancelledBy("inspect_electron_page", signal);
};

const report = async (
  progress: ProgressReporter | undefined,
  completed: number,
  message: string,
): Promise<void> =>
  await progress?.report({
    phase: "browser_observation",
    completed,
    total: 3,
    message,
    ...(completed === 3 ? { terminal: true } : {}),
  });
