import type { VsixPackage } from "../../src/domain/vsix/vsixPackage.js";

const emptyVsixRelations = () => ({
  vsixmanifest: [],
  package_json: [],
  disagreement: false,
});

export const vsixInspectionReport = (
  overrides: Partial<VsixPackage> = {},
): VsixPackage => ({
  artifact: {
    path: "/artifacts/demo.vsix",
    sha256: "a".repeat(64),
    bytes: 100,
  },
  vsix_identity: {
    id: "demo.hello",
    version: "1.2.3",
    publisher: "demo",
    target_platform: null,
    display_name: "Hello Demo",
    description: null,
  },
  package_identity: {
    name: "hello",
    publisher: "demo",
    version: "1.2.3",
  },
  identity_disagreements: [],
  engine: {
    vsixmanifest: "^1.74.0",
    package_json: "^1.74.0",
    disagreement: false,
  },
  target_platform: null,
  entry_points: {
    main: { path: "extension/out/extension.js", present: true },
    browser: null,
  },
  activation_events: [
    { event: "onCommand:demo.hello", eager: false },
    { event: "*", eager: true },
  ],
  contributes: {
    keys: [{ name: "commands", count: 1 }],
    commands: [{ command: "demo.hello", title: "Say Hello" }],
    commands_total: 1,
    commands_omitted: 0,
  },
  extension_dependencies: emptyVsixRelations(),
  extension_pack: emptyVsixRelations(),
  extension_kind: [],
  capabilities: {
    untrusted_workspaces: null,
    virtual_workspaces: null,
  },
  enabled_api_proposals: [],
  assets: [],
  signatures: { p7s: false, manifest: false },
  contents: [
    {
      name: "extension.vsixmanifest",
      path: "extension.vsixmanifest",
      uncompressed_size: 12,
      compressed_size: 12,
      encrypted: false,
      kind: "vsixmanifest",
      traverses: false,
    },
  ],
  member_kind_counts: {
    vsixmanifest: 1,
    package_json: 0,
    content_types: 0,
    opc: 0,
    signature: 0,
    javascript: 0,
    native_addon: 0,
    wasm: 0,
    executable: 0,
    shell_script: 0,
    nested_archive: 0,
    unknown: 0,
  },
  interesting_members: [],
  duplicate_paths: [],
  vsixmanifest: { path: "extension.vsixmanifest", bytes: 12 },
  package_json: { path: "extension/package.json", bytes: 20 },
  coverage: { status: "complete", entries: 1, examined_manifest_bytes: 32 },
  limitations: ["Package condition"],
  ...overrides,
});
