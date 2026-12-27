import type {
  AppleDeclarationRequest,
  AppleDeclarationRequests,
  AppleDeclarations,
} from "../../domain/apple/appleDeclarations.js";
import { readHelperPropertyLists } from "./HelperPropertyLists.js";
import { readApplePropertyList } from "./ApplePropertyList.js";

const MIB = 1024 * 1024;
const PLIST_BYTES = 16 * MIB;
const HELPER_BYTES = 256 * MIB;

interface Selection extends AppleDeclarationRequest {
  readonly maximumBytes: number;
}

type MemberContent =
  | { readonly kind: "read"; readonly bytes: Buffer }
  | { readonly kind: "missing" | "changed" | "oversized" }
  | { readonly kind: "unreadable"; readonly reason: string };

export type AppleMemberReader = (
  selections: readonly Selection[],
) => Promise<ReadonlyMap<string, MemberContent>>;

export const readAppleDeclarations = async (
  { plists, helpers }: AppleDeclarationRequests,
  readMembers: AppleMemberReader,
): Promise<AppleDeclarations> => {
  const contents = await readMembers([
    ...plists.map((plist) => ({ ...plist, maximumBytes: PLIST_BYTES })),
    ...helpers.map((helper) => ({ ...helper, maximumBytes: HELPER_BYTES })),
  ]);
  const read = async <T>(
    requests: readonly AppleDeclarationRequest[],
    maximumBytes: number,
    decode: (bytes: Buffer) => T | Promise<T>,
  ) => {
    const results = new Map<
      string,
      Awaited<T> | { readonly kind: "unknown"; readonly reason: string }
    >();
    for (const { path } of requests) {
      const content = contents.get(path) ?? { kind: "missing" };
      results.set(
        path,
        content.kind === "read"
          ? await decode(content.bytes)
          : { kind: "unknown", reason: unreadReason(content, maximumBytes) },
      );
    }
    return results;
  };
  return {
    plists: await read(plists, PLIST_BYTES, readApplePropertyList),
    helpers: await read(helpers, HELPER_BYTES, readHelperPropertyLists),
  };
};

const unreadReason = (
  content: Exclude<MemberContent, { readonly kind: "read" }>,
  maximumBytes: number,
): string => {
  switch (content.kind) {
    case "missing":
      return "artifact_path has no file at this path.";
    case "changed":
      return "The file in artifact_path does not match the inventoried SHA-256.";
    case "oversized":
      return `The file is larger than the ${String(maximumBytes)}-byte read allowance.`;
    case "unreadable":
      return content.reason;
  }
};
