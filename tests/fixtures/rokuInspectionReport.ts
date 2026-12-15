import type { RokuPackage } from "../../src/domain/roku/rokuPackage.js";

export const rokuInspectionReport = (
  overrides: Partial<RokuPackage> = {},
): RokuPackage => ({
  artifact: {
    path: "/artifacts/channel.zip",
    sha256: "a".repeat(64),
    bytes: 100,
  },
  manifest: { path: "manifest", bytes: 20 },
  identity: {
    title: "Demo Channel",
    major_version: "2",
    minor_version: "1",
    build_version: "42",
    version: "2.1.42",
    ui_resolutions: ["fhd"],
    bs_const: [],
  },
  manifest_entries: [
    { key: "title", value: "Demo Channel", raw: "title=Demo Channel", line: 1 },
  ],
  components: [],
  duplicate_component_names: [],
  extends_cycles: [],
  source_files: [],
  entry_points: [],
  contents: [
    {
      name: "manifest",
      path: "manifest",
      uncompressed_size: 20,
      compressed_size: 20,
      encrypted: false,
      kind: "manifest",
      traverses: false,
    },
  ],
  member_kind_counts: {
    manifest: 1,
    brightscript: 0,
    scenegraph_xml: 0,
    image: 0,
    font: 0,
    nested_archive: 0,
    unknown: 0,
  },
  unparsed_members: [],
  duplicate_paths: [],
  coverage: { status: "complete", entries: 1, examined_source_bytes: 0 },
  limitations: [
    "This workflow reads the developer package ZIP, its manifest, SceneGraph XML and BrightScript text without sideloading, running, or contacting a device.",
  ],
  ...overrides,
});
