/**
 * Entry file of the shared provider toolkit. Production code outside
 * src/resources imports the toolkit only from here; verify:module-boundaries
 * counts any other import as an import past the entry file. Export a name
 * here when a new outside use needs it.
 */
export {
  admitAsarHeader,
  asarHeaderAdmissionFailure,
  asarHeaderAdmissionRecovery,
  createAsarHeaderSignatureProbe,
  readAsarHeader,
  resolveAsarHeaderAdmission,
} from "./AsarHeader.js";
export type {
  AsarHeaderExtents,
  FinalAsarHeaderProbeObservation,
} from "./AsarHeader.js";
export {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
} from "./AnalysisCleanupLease.js";
export { artifactFileAdmissionFailure } from "./ArtifactFileAdmission.js";
export {
  ArtifactFileSource,
  assertArtifactFileSelectedSource,
} from "./ArtifactFileSource.js";
export {
  artifactOperationReason,
  artifactReaderTargetFailure,
  translateArtifactFailure,
  translateArtifactOperationFailure,
} from "./ArtifactOperationFailure.js";
export {
  ArtifactFileCancelled,
  ArtifactFileCleanupFailure,
  ArtifactFileFailureGroup,
  artifactFileCancellationCause,
  artifactFileCompletion,
  artifactFilePrimaryFacts,
  artifactOperationCause,
  artifactParseFailure,
  artifactReadCancelledBy,
  artifactSelectedPathErrno,
  assertArtifactReadActive,
  yieldArtifactRead,
  bindArtifactFileCleanup,
  mapArtifactFileFailure,
  withArtifactFileHandle,
  withArtifactRegularFile,
} from "./ArtifactFileOperation.js";
export type { ArtifactFilePrimaryFacts } from "./ArtifactFileOperation.js";
export {
  ArtifactEntryContentUnavailable,
  ArtifactReaderFailure,
  artifactFixedLimitFailure,
  artifactFormatFailure,
  malformedArtifact,
  malformedArtifactFor,
  truncatedArtifactFor,
  truncatedArtifact,
  unsupportedArtifact,
  readFailureError,
  artifactPrimaryCleanupLeases,
  assertProducedEntry,
  copyArtifactEntry,
  sameArtifactEntry,
  sameArtifactSourceIdentity,
} from "./ArtifactReader.js";
export { artifactReaderLimitFailure } from "./ArtifactReaderLimits.js";
export type {
  ArtifactEntry,
  ArtifactFixedLimit,
  ArtifactReader,
  ArtifactReaderTraversal,
  ArtifactTraversalOmission,
  ArtifactTraversalOptions,
  ArtifactTraversalSink,
  CleanupFailedRead,
} from "./ArtifactReader.js";
export {
  assertArtifactSelectedSource,
  resolveArtifactSourcePath,
} from "./ArtifactSelectedSource.js";
export {
  DirectoryArtifactEntryAccessDenied,
  DirectoryArtifactReader,
  DirectoryArtifactRootFailure,
  DirectoryArtifactTraversalLimit,
} from "./DirectoryArtifactReader.js";
export type { DirectoryArtifactEntry } from "./DirectoryArtifactReader.js";
export { hostExecutableMarking } from "./hostExecutableMarking.js";
export {
  ArtifactResourceRetryFailure,
  ArtifactResourceScope,
} from "./ArtifactResourceScope.js";
export type {
  ArtifactCleanupAttempt,
  ArtifactResourceOwner,
  RetainedResourceScope,
} from "./ArtifactResourceScope.js";
export {
  selectedFileRequirement,
  closeArtifactScope,
  artifactFileCleanupError,
  withArtifactCleanupFailure,
  artifactFileCancellationError,
  projectOwnedArtifactIdentityFailure,
  projectOwnedArtifactInputFailure,
  projectSelectedArtifactFileFailure,
  projectStableArtifactFailure,
  readerIntegrityFailure,
  stableArtifactInputFailure,
  stableArtifactInputOptions,
} from "./StableArtifactFailure.js";
export type { RequestField } from "./StableArtifactFailure.js";
export {
  completedStableArtifactObservation,
  type CompletedStableArtifact,
} from "./StableArtifactObservation.js";
export type { TextFileOverwrite } from "./TextFileWrite.js";
export {
  fileAccessFailureReason,
  writeTextFile,
  writeTextParts,
} from "./TextFileWrite.js";
export {
  assertStableArtifactState,
  completedStableArtifact,
  completedStableArtifactStream,
  readAdmittedRange,
  readStableArtifact,
  streamStableArtifact,
  withStableArtifactHandle,
} from "./readStableArtifact.js";
export {
  artifactFileCeilingConstraint,
  artifactReadBudgetConstraint,
} from "./artifactReadBudget.js";
export type {
  StableArtifactFileSystem,
  StableArtifactHandle,
  StableArtifactHandleOptions,
  StableArtifactSnapshot,
  StableArtifactStream,
  StableArtifactStreamOptions,
} from "./readStableArtifact.js";
export {
  ArtifactPathRegistry,
  DestinationCaseCollisionFailure,
  DestinationPathUnrepresentableFailure,
  absoluteArtifactPathBasename,
  annotateEnglishUnicodeCaseCollisions,
  currentDirectoryPrefixLimitation,
  hasDestinationPath,
  normalizeArtifactPath,
  withoutCurrentDirectoryPrefix,
} from "./ArtifactPaths.js";
export { readMachoTargetEncryptionLimitations } from "./MachoTargetEncryption.js";
export {
  MachoTargetSourceVerificationFailure,
  withMachoTargetSource,
} from "./MachoTargetSource.js";
export type { MachoTargetSource } from "./MachoTargetSource.js";
export { SafeOutputTree } from "./SafeOutputTree.js";
export {
  SafeOutputTreeDestinationRefusal,
  outputDirectoryAdmissionRefusal,
} from "./SafeOutputTreeAdmission.js";
export { SafeOutputTreeCreationFailure } from "./SafeOutputTreeCreationFailure.js";
export { streamChunkToBuffer } from "./StreamBytes.js";
export { readArtifactFileChunks } from "./readArtifactFileChunks.js";
export { abortIfNeeded, digestReadableToCompletion } from "./StreamDigest.js";
export type { StreamDigest } from "./StreamDigest.js";
export {
  hashStableRootArtifact,
  hashStableRootArtifactHandle,
  openRootArtifact,
  releaseRootArtifact,
} from "./StableRootArtifact.js";
export {
  targetDigestChangedFailure,
  withArtifactTargetIdentity,
} from "./withArtifactTargetIdentity.js";
export {
  isZipFileEntry,
  readBoundedZipMember,
  zipMemberSize,
} from "./boundedZipMember.js";
export { RandomAccessZipReader } from "./RandomAccessZipReader.js";
export { Zip64TailReader } from "./Zip64TailReader.js";
export {
  ZIP_READER_OPTIONS,
  ZipArtifactReader,
  decodeZipEntryText,
  zipEntryNameLimitations,
  zipEntryPath,
  zipDirectoryRecords,
  zipListingCoverage,
  zipLocalRecord,
  throwZipPackageFailure,
  ZIP_ZSTANDARD_WINDOW_CEILING,
} from "./ZipArtifactReader.js";
