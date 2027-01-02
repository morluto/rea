import { posix } from "node:path";
import type { ArtifactInventoryResult } from "../artifactGraph.js";
import { boundedList, type BoundedList } from "../boundedList.js";

type Occurrence = ArtifactInventoryResult["occurrences"][number];

const FIRMWARE_EXTENSIONS = new Set([
  ".bbf",
  ".bin",
  ".chk",
  ".dat",
  ".dfu",
  ".enc",
  ".fw",
  ".hex",
  ".image",
  ".img",
  ".itb",
  ".ota",
  ".pak",
  ".rbl",
  ".rom",
  ".sqfs",
  ".squashfs",
  ".stu",
  ".swu",
  ".trx",
  ".ubi",
  ".uf2",
  ".web",
]);
const MIN_FIRMWARE_BYTES = 16 * 1024;
const MIN_UNNAMED_FIRMWARE_BYTES = 1024 * 1024;
const MAX_NAMED_MEMBERS = 3;
const FILE_EXTENSION = /\.[a-z][a-z0-9]{0,9}$/iu;

const looksLikeFirmware = ({
  entry_kind: kind,
  declared_size: size,
  encrypted,
  logical_path: path,
}: Occurrence): boolean =>
  kind === "file" &&
  !encrypted &&
  size !== null &&
  (FIRMWARE_EXTENSIONS.has(posix.extname(path).toLowerCase())
    ? size >= MIN_FIRMWARE_BYTES
    : !FILE_EXTENSION.test(path) && size >= MIN_UNNAMED_FIRMWARE_BYTES);

const isOfficePackage = (rows: readonly Occurrence[]): boolean =>
  rows.some(({ logical_path: path }) => path === "[Content_Types].xml");

export const likelyFirmwareMembers = ({
  occurrences,
}: Pick<ArtifactInventoryResult, "occurrences">): {
  readonly named: BoundedList<Occurrence>;
  readonly largestExtractable: Occurrence | undefined;
} => {
  const members = isOfficePackage(occurrences)
    ? []
    : occurrences
        .filter(
          (row) => row.parent_occurrence_id !== null && looksLikeFirmware(row),
        )
        .toSorted(
          (left, right) =>
            (right.declared_size ?? 0) - (left.declared_size ?? 0),
        );
  return {
    named: boundedList(members, MAX_NAMED_MEMBERS),
    largestExtractable: members.find((row) => row.artifact_id !== null),
  };
};
