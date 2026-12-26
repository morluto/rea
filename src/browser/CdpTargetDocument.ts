import type { CdpConnection, CdpReceivedEvent } from "./CdpConnection.js";
import { selectCdpFrameIdentity } from "./CdpFrameIdentity.js";
import { onCdpTargetEvent } from "./CdpTargetEvents.js";
import {
  CdpDocumentTracker,
  cdpRootDocument,
  compareCdpDocuments,
  type CdpDocumentComparison,
  type CdpDocumentIdentity,
  type CdpTargetSession,
} from "./CdpTargetSession.js";
import { cdpFrameEvent, type CdpFrameEvent } from "./protocol/CdpEvents.js";
import {
  observedFrameUrl,
  type CdpFrameTree,
} from "./protocol/CdpFrameTree.js";

export type CdpRootNavigation =
  | { readonly kind: "unidentified"; readonly frame: CdpFrameEvent }
  | { readonly kind: "unreadable_child"; readonly frame: CdpFrameEvent }
  | {
      readonly kind: "navigated" | "within_document";
      readonly frame: CdpFrameEvent;
      readonly frameId: string;
      readonly comparison: CdpDocumentComparison;
    };

export class CdpTargetDocument {
  readonly #tracker: CdpDocumentTracker;
  readonly #listeners = new Set<(navigation: CdpRootNavigation) => void>();
  readonly #frames = new Map<string, CdpDocumentTracker>();
  readonly #frameListeners = new Set<(frameId: string) => void>();
  readonly #rootFrameBefore = new WeakMap<CdpReceivedEvent, string>();
  #unidentified = false;
  #unsubscribe: (() => void) | undefined;

  constructor(selected: CdpDocumentIdentity) {
    this.#tracker = new CdpDocumentTracker(selected);
  }

  static watch(
    session: {
      readonly connection: Pick<CdpConnection, "onEvent">;
      readonly sessionId: CdpTargetSession["sessionId"];
    },
    selected: CdpDocumentIdentity,
  ): CdpTargetDocument {
    const document = new CdpTargetDocument(selected);
    document.#unsubscribe = onCdpTargetEvent(
      session.connection,
      session.sessionId,
      (event) => document.ingest(event),
    );
    return document;
  }

  get selected(): CdpDocumentIdentity {
    return this.#tracker.selected;
  }

  get current(): CdpDocumentIdentity {
    return this.#tracker.current;
  }

  get changed(): boolean {
    return this.#tracker.changed;
  }

  get unknown(): boolean {
    return this.#tracker.unknown;
  }

  get unidentified(): boolean {
    return this.#unidentified;
  }

  rootFrameBefore(event: CdpReceivedEvent): string {
    return this.#rootFrameBefore.get(event) ?? this.#tracker.current.frameId;
  }

  observeTree(tree: CdpFrameTree): CdpDocumentComparison | undefined {
    for (const node of tree.frames) {
      const { frameId, identityIssue, parentRelation, parentIssue, loaderId } =
        node.facts;
      if (
        node === tree.root ||
        frameId === null ||
        identityIssue !== null ||
        parentIssue !== null ||
        parentRelation !== "child" ||
        this.#frames.has(frameId)
      )
        continue;
      this.#frames.set(
        frameId,
        new CdpDocumentTracker({
          frameId,
          loaderId: node.facts.loaderIssue === null ? loaderId : undefined,
        }),
      );
    }
    const document = cdpRootDocument(tree);
    return document === undefined ? undefined : this.observe(document);
  }

  compareSelected(document: CdpDocumentIdentity): CdpDocumentComparison {
    return compareCdpDocuments(this.#tracker.selected, document);
  }

  frameDocumentUnknown(frameId: string): boolean {
    return this.#frames.get(frameId)?.unknown ?? false;
  }

  onFrameDocumentChanged(listener: (frameId: string) => void): () => void {
    this.#frameListeners.add(listener);
    return () => this.#frameListeners.delete(listener);
  }

  observe(document: CdpDocumentIdentity): CdpDocumentComparison {
    return this.#tracker.observe(document);
  }

  onNavigation(listener: (navigation: CdpRootNavigation) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  ingest(event: CdpReceivedEvent): void {
    const current = this.#tracker.current;
    this.#rootFrameBefore.set(event, current.frameId);
    const frame = cdpFrameEvent(event);
    if (frame === undefined) return;
    const { facts } = frame;
    if (facts.kind === "detached") {
      if (facts.identityIssue === null && facts.frameId !== null)
        this.#frames.delete(facts.frameId);
      return;
    }
    if (facts.kind !== "navigated" && facts.kind !== "within_document") return;
    const identity = selectCdpFrameIdentity(facts, current.frameId);
    if (identity.identityIssue !== null || identity.parentIssue !== null) {
      const unreadableChild =
        identity.selection === "unknown" &&
        identity.parentRelation === "child" &&
        identity.identityIssue !== null;
      this.#notify({
        kind: unreadableChild ? "unreadable_child" : "unidentified",
        frame,
      });
      return;
    }
    if (identity.frameId === null) {
      if (identity.parentRelation !== "child")
        this.#notify({ kind: "unidentified", frame });
      return;
    }
    if (identity.selection === "other" && !identity.isRootReplacement) {
      if (facts.kind === "navigated")
        this.#observeFrame({
          frameId: identity.frameId,
          loaderId: facts.loaderIssue === null ? facts.loaderId : undefined,
        });
      else if (!this.#frames.has(identity.frameId))
        this.#frames.set(
          identity.frameId,
          new CdpDocumentTracker({ frameId: identity.frameId }),
        );
      return;
    }
    const url = observedFrameUrl(frame.url);
    if (facts.loaderIssue !== null) {
      const comparison = this.#tracker.observe({
        frameId: identity.frameId,
        url,
      });
      this.#notify(
        comparison === "changed"
          ? { kind: "navigated", frame, frameId: identity.frameId, comparison }
          : { kind: "unidentified", frame },
      );
      return;
    }
    const comparison = this.#tracker.observe(
      facts.kind === "navigated"
        ? { frameId: identity.frameId, loaderId: facts.loaderId, url }
        : { ...current, url },
    );
    this.#notify({
      kind: facts.kind,
      frame,
      frameId: identity.frameId,
      comparison,
    });
  }

  close(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#listeners.clear();
    this.#frameListeners.clear();
  }

  #observeFrame(observed: CdpDocumentIdentity): void {
    const tracker = this.#frames.get(observed.frameId);
    if (tracker === undefined) {
      this.#frames.set(observed.frameId, new CdpDocumentTracker(observed));
      return;
    }
    if (tracker.observe(observed) !== "changed") return;
    this.#frames.set(observed.frameId, new CdpDocumentTracker(observed));
    for (const listener of this.#frameListeners) listener(observed.frameId);
  }

  #notify(navigation: CdpRootNavigation): void {
    if (navigation.kind === "unidentified") this.#unidentified = true;
    for (const listener of this.#listeners) listener(navigation);
  }
}
