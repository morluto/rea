import {
  inspectDesktopApplicationInputSchema,
  type DesktopApplication,
  type DesktopFile,
} from "../../src/domain/desktopApplication.js";

const rootPath = "/fixtures/app";
const sha256 = "a".repeat(64);
export const desktopFile = (
  index: number,
  issues: string[],
  prefix = "",
): DesktopFile => {
  const path = `${prefix}file-${index}.dll`;
  return {
    file_id: `dsf_${index.toString(16).padStart(64, "0")}`,
    path,
    local_path: `${rootPath}/${path}`,
    kind: "file",
    bytes: 1,
    identity: null,
    read_status: "examined",
    ranges: [],
    facts: [],
    issues,
  };
};

export const desktopFilesReport = (
  files: DesktopFile[],
): DesktopApplication => {
  const { max_entries, max_probe_bytes } =
    inspectDesktopApplicationInputSchema.parse({ path: rootPath });
  return {
    root: {
      path: rootPath,
      canonical_path: rootPath,
      namespace_id: `dsr_${sha256}`,
      identity: { device: "1", inode: "2" },
      snapshot_sha256: sha256,
      identity_scope: "examined-metadata-and-read-ranges",
    },
    files,
    omissions: [],
    candidates: [],
    components: [],
    next_probes: [],
    deferred_probes: [],
    coverage: {
      status: "complete-within-scan",
      entries_examined: files.length,
      files_probed: files.length,
      bytes_read: files.length,
      symlinks_not_followed: 0,
      special_entries_omitted: 0,
      limits: { max_entries, max_probe_bytes },
    },
    limitations: [],
  };
};
