import {
  APPLE_DECLARATION_BUDGET,
  type AppleDeclarationRequest,
  type AppleDeclarationRequests,
  type AppleDeclarations,
} from "../../domain/apple/appleDeclarations.js";
import { readHelperPropertyLists } from "./HelperPropertyLists.js";
import { readApplePropertyList } from "./ApplePropertyList.js";

interface Selection extends AppleDeclarationRequest {
  readonly maximumBytes: number;
  readonly accept: (bytes: Buffer) => Promise<void>;
}

type MemberOutcome =
  | { readonly kind: "read" | "missing" | "changed" | "oversized" }
  | { readonly kind: "unreadable"; readonly reason: string };

export type AppleMemberReader = (
  selections: readonly Selection[],
) => Promise<ReadonlyMap<string, MemberOutcome>>;

interface UnreadDeclaration {
  readonly kind: "unknown";
  readonly reason: string;
}

const declarationReads = <T>(
  requests: readonly AppleDeclarationRequest[],
  maximumBytes: number,
  decode: (bytes: Buffer) => T | Promise<T>,
) => {
  const results = new Map<string, T | UnreadDeclaration>();
  return {
    selections: requests.map((request): Selection => ({
      ...request,
      maximumBytes,
      accept: async (bytes) => {
        results.set(request.path, await decode(bytes));
      },
    })),
    complete: (outcomes: ReadonlyMap<string, MemberOutcome>) => {
      for (const { path } of requests)
        if (!results.has(path))
          results.set(path, {
            kind: "unknown",
            reason: unreadReason(outcomes.get(path), maximumBytes),
          });
      return results;
    },
  };
};

export const readAppleDeclarations = async (
  requests: AppleDeclarationRequests,
  maximumBytes: number,
  readMembers: AppleMemberReader,
): Promise<AppleDeclarations> => {
  const plists = declarationReads(
    requests.plists,
    maximumBytes,
    readApplePropertyList,
  );
  const helpers = declarationReads(
    requests.helpers,
    maximumBytes,
    readHelperPropertyLists,
  );
  const outcomes = await readMembers([
    ...plists.selections,
    ...helpers.selections,
  ]);
  return {
    plists: plists.complete(outcomes),
    helpers: helpers.complete(outcomes),
  };
};

const unreadReason = (
  outcome: MemberOutcome | undefined,
  maximumBytes: number,
): string => {
  switch (outcome?.kind) {
    case "changed":
      return "The file in artifact_path does not match the inventoried SHA-256.";
    case "oversized":
      return `The file is larger than max_declaration_bytes (${String(maximumBytes)}). Raise it on the next call, up to ${String(APPLE_DECLARATION_BUDGET.maximum)}.`;
    case "unreadable":
      return outcome.reason;
    default:
      return "artifact_path has no file at this path.";
  }
};
