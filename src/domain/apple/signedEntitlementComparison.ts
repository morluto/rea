import { equalJsonValues, type JsonValue } from "../jsonValue.js";
import {
  compareEntitlements,
  type Entitlements,
} from "./provisioningEntitlements.js";
import type {
  EntitlementComparison,
  SignedEntitlementSlice,
} from "./provisioningProfile.js";

export interface SignedEntitlements {
  readonly slice: SignedEntitlementSlice;
  readonly entitlements: Entitlements | null;
  readonly ambiguous: boolean;
}

const signedByEverySlice = (
  slices: readonly SignedEntitlements[],
):
  | { readonly entitlements: Entitlements }
  | {
      readonly entitlements: null;
      readonly reason: string;
      readonly differ?: true;
    } => {
  const unread = slices.find(({ slice }) => slice.status === "unreadable");
  if (unread !== undefined)
    return {
      entitlements: null,
      reason: `The ${unread.slice.architecture} slice's signature could not be read: ${unread.slice.reason ?? "unknown reason"}`,
    };
  const [first, ...rest] = slices;
  if (slices.every(({ slice }) => slice.status === "unsigned"))
    return { entitlements: null, reason: "The executable is not signed." };
  const entitlements = first?.entitlements ?? null;
  if (
    entitlements === null ||
    rest.some(
      (slice) =>
        slice.entitlements === null ||
        !equalJsonValues(
          slice.entitlements as JsonValue,
          entitlements as JsonValue,
        ),
    )
  )
    return {
      entitlements: null,
      differ: true,
      reason:
        "The executable's slices are not signed with the same entitlements.",
    };
  return { entitlements };
};

export const compareSignedEntitlements = (
  slices: readonly SignedEntitlements[],
  allowlist: {
    readonly source: "der" | "plist";
    readonly entitlements: Entitlements;
    readonly ambiguous: boolean;
  } | null,
  platform: "macos" | "other",
  profilePresent: boolean,
): EntitlementComparison => {
  const signed = signedByEverySlice(slices);
  const facts = {
    allowlist_source: allowlist?.source ?? null,
    signed: signed.entitlements,
    slices: slices.map(({ slice, entitlements }) =>
      signed.entitlements === null && signed.differ === true
        ? { ...slice, entitlements }
        : slice,
    ),
  };
  const unknown = (reason: string): EntitlementComparison => ({
    status: "unknown",
    reason,
    ...facts,
    claims: [],
    unused: [],
  });
  if (signed.entitlements === null) return unknown(signed.reason);
  if (allowlist === null)
    return unknown(
      profilePresent
        ? "The profile's entitlement allowlist could not be read."
        : "The bundle has no embedded profile to compare with.",
    );
  const repeated = slices.find(({ ambiguous }) => ambiguous);
  if (repeated !== undefined)
    return unknown(
      `The ${repeated.slice.architecture} slice's entitlements declare a key more than once, so what the app claims is ambiguous.`,
    );
  if (allowlist.ambiguous)
    return unknown(
      "The profile's property list declares a key more than once, so its entitlement allowlist is ambiguous.",
    );
  return {
    status: "compared",
    reason: null,
    ...facts,
    ...compareEntitlements(
      signed.entitlements,
      allowlist.entitlements,
      platform,
    ),
  };
};

export const unavailableEntitlements = (
  reason: string,
): EntitlementComparison => ({
  status: "unknown",
  reason,
  allowlist_source: null,
  signed: null,
  slices: [],
  claims: [],
  unused: [],
});
