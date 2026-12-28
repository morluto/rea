import { expect, it } from "vitest";

import {
  MACOS_PKG_MAX_METADATA_RECORDS,
  MACOS_PKG_MAX_METADATA_XML_NODES,
} from "../../domain/macosPkgFormat.js";
import { parseDistributionXml, parsePackageInfoXml } from "./InstallerXml.js";

const distribution = (installKBytes: string): Buffer =>
  Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>
<installer-gui-script minSpecVersion="2">
  <pkg-ref id="com.rea.fixture" version="1.0.0" installKBytes="${installKBytes}">#A.pkg</pkg-ref>
</installer-gui-script>`,
    "utf8",
  );

const installKBytesOf = (installKBytes: string): number | null => {
  const parsed = parseDistributionXml(distribution(installKBytes));
  if (!parsed.ok) throw new Error("Distribution fixture did not parse");
  return parsed.value.pkg_refs[0]?.install_kbytes ?? null;
};

it("keeps installKBytes up to the uint32 maximum", () => {
  expect(installKBytesOf("0")).toBe(0);
  expect(installKBytesOf("4294967295")).toBe(4_294_967_295);
});

it("reports installKBytes past uint32 as unknown", () => {
  expect(installKBytesOf("4294967296")).toBeNull();
  expect(installKBytesOf("9007199254740993")).toBeNull();
  expect(installKBytesOf("-1")).toBeNull();
});

it("counts check script length in UTF-8 bytes", () => {
  const parsed = parseDistributionXml(
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>
<installer-gui-script minSpecVersion="2">
  <installation-check script="check()"><script>"é✓"</script></installation-check>
  <volume-check>"日本"</volume-check>
</installer-gui-script>`,
      "utf8",
    ),
  );
  if (!parsed.ok) throw new Error("Distribution fixture did not parse");
  expect(parsed.value.installation_check_script_bytes).toBe(7);
  expect(parsed.value.volume_check_script_bytes).toBe(8);
});

it("reads allowed OS versions declared inside volume-check", () => {
  const parsed = parseDistributionXml(
    Buffer.from(
      `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <volume-check>
    <allowed-os-versions>
      <os-version min="10.15"/>
      <os-version min="13.0" max="15.0"/>
    </allowed-os-versions>
  </volume-check>
</installer-gui-script>`,
      "utf8",
    ),
  );
  if (!parsed.ok) throw new Error("Distribution fixture did not parse");
  expect(parsed.value.allowed_os_versions).toEqual([
    { min: "10.15", max: null },
    { min: "13.0", max: "15.0" },
  ]);
});

it("counts volume-check OS versions against the metadata record allowance", () => {
  const xml = Buffer.from(
    `<installer-gui-script minSpecVersion="2">
      <pkg-ref id="a"/>
      <allowed-os-versions><os-version min="12.0"/></allowed-os-versions>
      <volume-check><allowed-os-versions><os-version min="14.0"/></allowed-os-versions></volume-check>
    </installer-gui-script>`,
    "utf8",
  );
  const parsed = parseDistributionXml(xml, { remainingRecords: 3 });
  if (!parsed.ok) throw new Error("Distribution fixture did not parse");
  expect(parsed.value.allowed_os_versions).toEqual([
    { min: "12.0", max: null },
    { min: "14.0", max: null },
  ]);
  expect(parseDistributionXml(xml, { remainingRecords: 2 }).ok).toBe(false);
});

it("reads a Distribution with the older installer-script root", () => {
  const children = `
    <title>Podman 5.8.0</title>
    <options customize="never" hostArchitectures="x86_64,arm64"/>
    <volume-check><allowed-os-versions><os-version min="13.0"/></allowed-os-versions></volume-check>
    <choices-outline><line choice="podman"/></choices-outline>
    <choice id="podman" title="podman"><pkg-ref id="podman.pkg"/></choice>
    <pkg-ref id="podman.pkg" version="5.8.0" installKBytes="2048">podman.pkg</pkg-ref>`;
  const parse = (root: string) =>
    parseDistributionXml(
      Buffer.from(
        `<?xml version="1.0" encoding="utf-8" standalone="no"?>
<${root} minSpecVersion="1.000000">${children}</${root}>`,
        "utf8",
      ),
    );
  const older = parse("installer-script");
  expect(older).toEqual({
    ok: true,
    value: {
      title: "Podman 5.8.0",
      pkg_refs: [{ id: "podman.pkg", version: "5.8.0", install_kbytes: 2048 }],
      choices: ["podman"],
      allowed_os_versions: [{ min: "13.0", max: null }],
      installation_check_script_bytes: null,
      volume_check_script_bytes: 0,
    },
  });
  expect(older).toEqual(parse("installer-gui-script"));
  expect(parse("installer-scripts").ok).toBe(false);
});

it("lists distinct choices across every choices-outline in encounter order", () => {
  const parsed = parseDistributionXml(
    Buffer.from(
      `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="1">
  <choices-outline ui="SoftwareUpdate">
    <line choice="su"/>
  </choices-outline>
  <choices-outline ui="InstallAssistant">
    <line choice="su">
      <line choice="assistant"/>
    </line>
  </choices-outline>
  <choices-outline ui="MajorOSInfo">
    <line choice="major"/>
  </choices-outline>
  <choices-outline>
    <line choice="manual"/>
    <line choice="assistant"/>
  </choices-outline>
</installer-gui-script>`,
      "utf8",
    ),
  );
  if (!parsed.ok) throw new Error("Distribution fixture did not parse");
  expect(parsed.value.choices).toEqual(["su", "assistant", "major", "manual"]);
});

it("enforces the metadata record allowance across multiple choices-outlines", () => {
  const xml = Buffer.from(
    `<installer-gui-script minSpecVersion="2">
      <pkg-ref id="a"/>
      <choices-outline ui="SoftwareUpdate">
        <line choice="c1"/>
      </choices-outline>
      <choices-outline>
        <line choice="c1"/>
        <line choice="c2"><line choice="c3"/></line>
      </choices-outline>
      <allowed-os-versions><os-version min="14.0"/></allowed-os-versions>
    </installer-gui-script>`,
    "utf8",
  );
  const parsed = parseDistributionXml(xml, { remainingRecords: 5 });
  expect(parsed.ok).toBe(true);
  if (parsed.ok) expect(parsed.value.choices).toEqual(["c1", "c2", "c3"]);

  const overChoicesLimit = parseDistributionXml(xml, {
    remainingRecords: 3,
    maxRecords: 3,
  });
  expect(overChoicesLimit.ok).toBe(false);
  if (!overChoicesLimit.ok) {
    expect(overChoicesLimit.error).toMatchObject({
      kind: "limit",
      failure: {
        field: "Distribution",
        limit: {
          name: "macos_pkg_metadata_records",
          maximum: 3,
          required: 4,
        },
      },
    });
  }

  expect(parseDistributionXml(xml, { remainingRecords: 4 }).ok).toBe(false);
});

it("refuses installer XML with an unrelated root element", () => {
  const junk = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<junk/>`,
    "utf8",
  );
  const distribution = parseDistributionXml(junk);
  expect(distribution.ok).toBe(false);
  if (!distribution.ok)
    expect(distribution.error.failure.detail).toBe(
      "Distribution XML root is not <installer-gui-script> or <installer-script>",
    );
  const packageInfo = parsePackageInfoXml(junk);
  expect(packageInfo.ok).toBe(false);
  if (!packageInfo.ok)
    expect(packageInfo.error.failure.detail).toBe(
      "PackageInfo XML root is not <pkg-info>",
    );
});

const packageInfo = (body: string) => {
  const parsed = parsePackageInfoXml(
    Buffer.from(`<pkg-info identifier="org.example">${body}</pkg-info>`),
  );
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};

it("lists bundles that older PackageInfo files describe inside bundle-version", () => {
  const { bundles } = packageInfo(`<bundle-version>
    <bundle path="./Library/Extensions/Disk.kext" CFBundleShortVersionString="1830.20" CFBundleVersion="1830" id="org.example.disk" CFBundleIdentifier="org.example.disk"/>
    <bundle path="./Library/Extensions/Lan.kext" CFBundleVersion="1827" id="org.example.lan"/>
  </bundle-version>`);
  expect(bundles).toEqual([
    {
      id: "org.example.disk",
      path: "./Library/Extensions/Disk.kext",
      cf_bundle_identifier: "org.example.disk",
      cf_bundle_version: "1830",
      cf_bundle_short_version: "1830.20",
    },
    {
      id: "org.example.lan",
      path: "./Library/Extensions/Lan.kext",
      cf_bundle_identifier: null,
      cf_bundle_version: "1827",
    },
  ]);
});

it("does not list the id references of a current PackageInfo as bundles", () => {
  const { bundles } = packageInfo(`
    <bundle path="./App.app" id="org.example.app" CFBundleVersion="7"/>
    <bundle-version><bundle id="org.example.app"/></bundle-version>
    <upgrade-bundle><bundle id="org.example.app"/></upgrade-bundle>
    <strict-identifier><bundle id="org.example.app"/></strict-identifier>
    <relocate><bundle id="org.example.app"/></relocate>`);
  expect(bundles).toEqual([
    {
      id: "org.example.app",
      path: "./App.app",
      cf_bundle_identifier: null,
      cf_bundle_version: "7",
    },
  ]);
});

it("does not repeat a bundle that bundle-version references by path", () => {
  const { bundles } = packageInfo(`
    <bundle path="./App.app" id="a" CFBundleVersion="7"/>
    <bundle-version><bundle path="./App.app" id="a"/></bundle-version>
    <bundle-version><bundle path="./Other.app" id="b"/></bundle-version>`);
  expect(bundles.map(({ id }) => id)).toEqual(["a", "b"]);
});

it("links nested bundles to the bundle their path starts from", () => {
  const { bundles } = packageInfo(`
    <bundle path="./Applications/A.app" id="a">
      <bundle path="./Contents/Frameworks/B.framework" id="b">
        <bundle path="./XPCServices/C.xpc" id="c"/>
      </bundle>
      <bundle path="./Contents/PlugIns/D.appex" id="d"/>
    </bundle>
    <bundle path="./Applications/E.app" id="e"/>
    <bundle-version>
      <bundle path="./Applications/F.app" id="f">
        <bundle path="./Contents/G.bundle" id="g"/>
      </bundle>
    </bundle-version>`);
  expect(
    bundles.map(({ id, path, parent_index: parent }) => [id, path, parent]),
  ).toEqual([
    ["a", "./Applications/A.app", undefined],
    ["b", "./Contents/Frameworks/B.framework", 0],
    ["c", "./XPCServices/C.xpc", 1],
    ["d", "./Contents/PlugIns/D.appex", 0],
    ["e", "./Applications/E.app", undefined],
    ["f", "./Applications/F.app", undefined],
    ["g", "./Contents/G.bundle", 5],
  ]);
});

it("lists every install script when a bundle brings its own", () => {
  const facts = packageInfo(`<scripts>
    <preinstall file="./preflight" component-id="org.example.app"/>
    <postinstall file="./app-postinstall" component-id="org.example.app"/>
    <postinstall file="./postinstall"/>
  </scripts>`);
  expect(facts).toMatchObject({
    preinstall: "./preflight",
    postinstall: "./postinstall",
  });
  expect(facts.install_scripts).toEqual([
    {
      kind: "preinstall",
      file: "./preflight",
      component_id: "org.example.app",
    },
    {
      kind: "postinstall",
      file: "./app-postinstall",
      component_id: "org.example.app",
    },
    { kind: "postinstall", file: "./postinstall", component_id: null },
  ]);
});

it("lists repeated package scripts and keeps the first as the summary", () => {
  const facts = packageInfo(
    `<scripts><postinstall file="./postinstall"/><postinstall file="./postflight"/></scripts>`,
  );
  expect(facts.preinstall).toBeNull();
  expect(facts.postinstall).toBe("./postinstall");
  expect(facts.install_scripts?.map(({ file }) => file)).toEqual([
    "./postinstall",
    "./postflight",
  ]);
});

it("lists scripts from every place that declares them", () => {
  const facts = packageInfo(`
    <postinstall file="./direct"/>
    <scripts><postinstall component-id="a"/><postinstall file="./first"/></scripts>
    <scripts><postinstall file="./second"/></scripts>`);
  expect(facts.postinstall).toBe("./direct");
  expect(facts.install_scripts?.map(({ file }) => file)).toEqual([
    "./direct",
    null,
    "./first",
    "./second",
  ]);
});

it("summarizes a script that names a file over one that does not", () => {
  const facts = packageInfo(
    `<scripts><postinstall/><postinstall file="./app" component-id="a"/></scripts>`,
  );
  expect(facts.postinstall).toBe("./app");
  expect(facts.install_scripts).toHaveLength(2);
});

it("lists a lone script that names no file", () => {
  const facts = packageInfo(`<scripts><postinstall/></scripts>`);
  expect(facts.postinstall).toBeNull();
  expect(facts.install_scripts).toEqual([
    { kind: "postinstall", file: null, component_id: null },
  ]);
});

it("omits the script list when the two summary fields already say everything", () => {
  const facts = packageInfo(
    `<scripts><preinstall file="./preinstall"/><postinstall file="./postinstall"/></scripts>`,
  );
  expect(facts).toMatchObject({
    preinstall: "./preinstall",
    postinstall: "./postinstall",
  });
  expect(facts).not.toHaveProperty("install_scripts");
});

it("counts nested bundles and listed scripts against the record allowance", () => {
  const xml = Buffer.from(`<pkg-info>
    <bundle path="./A.app"><bundle path="./B.bundle"/></bundle>
    <bundle-version><bundle path="./C.app"/><bundle id="c"/></bundle-version>
    <scripts><preinstall file="./one"/><preinstall file="./two"/></scripts>
  </pkg-info>`);
  expect(parsePackageInfoXml(xml, { remainingRecords: 6 }).ok).toBe(true);
  const refused = parsePackageInfoXml(xml, { remainingRecords: 5 });
  expect(refused).toMatchObject({
    ok: false,
    error: { failure: { limit: { name: "macos_pkg_metadata_records" } } },
  });
});

it("refuses PackageInfo XML that exceeds the bundle/record allowance", () => {
  const xml = Buffer.from(
    `<pkg-info identifier="com.rea.many">${"<bundle/>".repeat(5)}</pkg-info>`,
    "utf8",
  );
  const okWithinLimit = parsePackageInfoXml(xml, { remainingRecords: 6 });
  expect(okWithinLimit.ok).toBe(true);
  if (okWithinLimit.ok) expect(okWithinLimit.value.bundles).toHaveLength(5);

  const overLimit = parsePackageInfoXml(xml, { remainingRecords: 5 });
  expect(overLimit.ok).toBe(false);
  if (!overLimit.ok) {
    expect(overLimit.error.message).toContain("artifact_limits.expanded_bytes");
    expect(overLimit.error).toMatchObject({
      kind: "limit",
      failure: {
        field: "PackageInfo",
        limit: {
          name: "macos_pkg_metadata_records",
          maximum: MACOS_PKG_MAX_METADATA_RECORDS,
        },
      },
    });
  }
});

it("refuses PackageInfo XML that exceeds the XML node ceiling before DOM construction", () => {
  const xml = Buffer.from(
    `<pkg-info>${"<bundle/>".repeat(MACOS_PKG_MAX_METADATA_XML_NODES)}</pkg-info>`,
    "utf8",
  );
  const parsed = parsePackageInfoXml(xml);
  expect(parsed.ok).toBe(false);
  if (!parsed.ok) {
    expect(parsed.error.message).toContain("artifact_limits.expanded_bytes");
    expect(parsed.error).toMatchObject({
      kind: "limit",
      failure: {
        field: "PackageInfo",
        limit: {
          name: "macos_pkg_metadata_xml_nodes",
          maximum: MACOS_PKG_MAX_METADATA_XML_NODES,
        },
      },
    });
  }
});

it("refuses Distribution XML that exceeds the metadata record allowance", () => {
  const xml = Buffer.from(
    `<installer-gui-script minSpecVersion="2">
      <pkg-ref id="a"/><pkg-ref id="b"/>
      <choices-outline><line choice="c1"><line choice="c2"/></line></choices-outline>
      <allowed-os-versions><os-version min="14.0"/></allowed-os-versions>
    </installer-gui-script>`,
    "utf8",
  );
  expect(parseDistributionXml(xml, { remainingRecords: 5 }).ok).toBe(true);
  const overLimit = parseDistributionXml(xml, { remainingRecords: 4 });
  expect(overLimit.ok).toBe(false);
  if (!overLimit.ok) {
    expect(overLimit.error.message).toContain("artifact_limits.expanded_bytes");
    expect(overLimit.error).toMatchObject({
      kind: "limit",
      failure: {
        field: "Distribution",
        limit: {
          name: "macos_pkg_metadata_records",
          maximum: MACOS_PKG_MAX_METADATA_RECORDS,
        },
      },
    });
  }
});

it("admits larger PackageInfo metadata when caller-scaled record and XML-node allowances are raised", () => {
  const bundleCount = MACOS_PKG_MAX_METADATA_RECORDS + 100;
  const xml = Buffer.from(
    `<pkg-info identifier="com.rea.large">${"<bundle/>".repeat(bundleCount)}</pkg-info>`,
    "utf8",
  );
  const defaultParsed = parsePackageInfoXml(xml);
  expect(defaultParsed.ok).toBe(false);

  const raisedMaxRecords = bundleCount + 1;
  const raisedParsed = parsePackageInfoXml(xml, {
    remainingRecords: raisedMaxRecords,
    maxRecords: raisedMaxRecords,
    maxXmlNodes: raisedMaxRecords * 16,
  });
  expect(raisedParsed.ok).toBe(true);
  if (raisedParsed.ok) {
    expect(raisedParsed.value.bundles).toHaveLength(bundleCount);
  }
});
