import type { BigIntStats } from "node:fs";

import type { ArtifactResourceScope } from "../resources/index.js";
import type {
  ReferenceSourceEntry,
  ReferenceSourceExclusionKind,
  ReferenceSourceResult,
  ReferenceSourceRootFailure,
} from "./ReferenceSourceReaderTypes.js";
import type { DirectoryValidation } from "./ReferenceSourceReaderValidate.js";

export type PendingDirectory = {
  readonly path: string;
  validation?: Promise<DirectoryValidation>;
};

export type TraversalState = {
  readonly resources: ArtifactResourceScope;
  readonly root: string;
  readonly rootIdentity: BigIntStats;
  readonly signal?: AbortSignal;
  readonly beforeDirectory?: (
    path: string,
  ) => Promise<ReferenceSourceResult<undefined>>;
  readonly shouldExclude?: (
    path: string,
    kind: ReferenceSourceExclusionKind,
  ) => boolean;
  readonly entries: ReferenceSourceEntry[];
  readonly exclusions: Array<{
    readonly path: string;
    readonly kind: ReferenceSourceExclusionKind;
  }>;
  readonly pending: PendingDirectory[];
  readonly settling: Promise<void>[];
  openingLookups: number;
  rootFailure?: ReferenceSourceRootFailure;
  rootFailureCause?: { readonly value: unknown };
  bytesRead: number;
};

export type StableFileRequest = {
  readonly resources: ArtifactResourceScope;
  readonly root: string;
  readonly rootIdentity: BigIntStats;
  readonly absolute: string;
  readonly path: string;
  readonly expected: BigIntStats;
  readonly signal?: AbortSignal;
};
