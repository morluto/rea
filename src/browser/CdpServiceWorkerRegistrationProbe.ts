import type {
  CdpCommandParams,
  CdpCommandResult,
} from "./protocol/CdpCommands.js";

type ProbeCommand =
  | "Page.getFrameTree"
  | "Page.createIsolatedWorld"
  | "Runtime.evaluate"
  | "Storage.getStorageKey";

type ProbeSend = <Method extends ProbeCommand>(
  sessionId: string,
  method: Method,
  params?: CdpCommandParams<Method>,
) => Promise<CdpCommandResult<Method>>;

interface FrameDocument {
  readonly sessionId: string;
  readonly loaderId: string;
  readonly parentId: string | null;
}

type FrameDocuments = ReadonlyMap<string, FrameDocument>;

const readDocuments = async (
  send: ProbeSend,
  sessionIds: readonly string[],
  frameCount: number,
): Promise<FrameDocuments | undefined> => {
  const documents = new Map<string, FrameDocument>();
  let rootId: string | undefined;
  for (const sessionId of sessionIds) {
    const tree = await send(sessionId, "Page.getFrameTree");
    if (tree.omittedFrames) return undefined;
    for (const frame of tree.frames) {
      const { frameId, loaderId, parentId, parentIssue } = frame.facts;
      if (
        frameId === null ||
        !loaderId ||
        parentIssue !== null ||
        documents.has(frameId) ||
        (frame.enclosing !== undefined &&
          frame.enclosing.facts.frameId !== parentId)
      )
        return undefined;
      if (parentId === null) {
        if (rootId !== undefined || sessionId !== sessionIds[0])
          return undefined;
        rootId = frameId;
      }
      documents.set(frameId, { sessionId, loaderId, parentId });
    }
  }
  if (rootId === undefined || documents.size !== frameCount) return undefined;
  return isRootedAt(documents, rootId) ? documents : undefined;
};

const isRootedAt = (documents: FrameDocuments, rootId: string): boolean => {
  const rooted = new Set([rootId]);
  for (const frameId of documents.keys()) {
    const pending = new Set<string>();
    let current: string | null | undefined = frameId;
    while (current != null && !rooted.has(current)) {
      if (pending.has(current)) return false;
      pending.add(current);
      current = documents.get(current)?.parentId;
    }
    if (current == null) return false;
    for (const member of pending) rooted.add(member);
  }
  return true;
};

const sameDocuments = (first: FrameDocuments, last: FrameDocuments): boolean =>
  first.size === last.size &&
  [...first].every(([id, start]) => {
    const end = last.get(id);
    return (
      end?.loaderId === start.loaderId &&
      end.sessionId === start.sessionId &&
      end.parentId === start.parentId
    );
  });

export const probeCdpServiceWorkerRegistrations = async ({
  send,
  sessionIds,
  frameCount,
  expression,
  confirmPolicy,
}: {
  send: ProbeSend;
  sessionIds: readonly string[];
  frameCount: number;
  expression: string;
  confirmPolicy: () => Promise<void>;
}): Promise<"clear" | "blocked" | "unknown"> => {
  const documents = await readDocuments(send, sessionIds, frameCount);
  if (documents === undefined) return "unknown";
  await confirmPolicy();
  const results = new Map<string, null | "not_applicable" | "containerless">();
  for (const [frameId, { sessionId }] of documents) {
    const { executionContextId } = await send(
      sessionId,
      "Page.createIsolatedWorld",
      {
        frameId,
        worldName: "rea-service-worker-registration-check",
      },
    );
    const response = await send(sessionId, "Runtime.evaluate", {
      contextId: executionContextId,
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (response.exceptionDetails !== undefined) return "unknown";
    const value = response.result.value;
    if (value === "service_worker_blocked") return "blocked";
    if (
      value !== null &&
      value !== "not_applicable" &&
      value !== "containerless"
    )
      return "unknown";
    results.set(frameId, value);
  }
  const keys = new Map<string, string>();
  const storageKey = async (frameId: string): Promise<string> => {
    const cached = keys.get(frameId);
    if (cached !== undefined) return cached;
    const { storageKey: value } = await send(
      documents.get(frameId)!.sessionId,
      "Storage.getStorageKey",
      { frameId },
    );
    keys.set(frameId, value);
    return value;
  };
  for (const [frameId, result] of results) {
    if (result !== "containerless") continue;
    const key = await storageKey(frameId);
    let confirmed = false;
    let parentId = documents.get(frameId)!.parentId;
    while (parentId !== null && key && (await storageKey(parentId)) === key) {
      if (results.get(parentId) === null) {
        confirmed = true;
        break;
      }
      parentId = documents.get(parentId)!.parentId;
    }
    if (!confirmed) return "unknown";
  }
  const current = await readDocuments(send, sessionIds, frameCount);
  return current !== undefined && sameDocuments(documents, current)
    ? "clear"
    : "unknown";
};
