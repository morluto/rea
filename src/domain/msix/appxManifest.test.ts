import { describe, expect, it } from "vitest";
import { parseAppxManifest } from "./appxManifest.js";

const SAMPLE_MSIX_MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<Package
  xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
  xmlns:uap4="http://schemas.microsoft.com/appx/manifest/uap/windows10/4"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
  xmlns:uap5="http://schemas.microsoft.com/appx/manifest/uap/windows10/5">
  <Identity
    Name="Contoso.SampleApp"
    Publisher="CN=Contoso"
    Version="1.2.3.4"
    ProcessorArchitecture="x64"
    ResourceId="en-US" />
  <Properties>
    <DisplayName>Contoso Sample</DisplayName>
    <PublisherDisplayName>Contoso Inc.</PublisherDisplayName>
    <Logo>Assets\\StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.17763.0" MaxVersionTested="10.0.22621.0" />
    <PackageDependency Name="Microsoft.VCLibs.140.00" MinVersion="14.0.30704.0" Publisher="CN=Microsoft Corporation" />
  </Dependencies>
  <Applications>
    <Application Id="App" Executable="Contoso.exe" EntryPoint="Windows.FullTrustApplication">
      <Extensions>
        <uap:Extension Category="windows.protocol" />
        <uap5:Extension Category="windows.appExecutionAlias" Executable="Contoso.exe" EntryPoint="Windows.FullTrustApplication" />
      </Extensions>
    </Application>
  </Applications>
  <Extensions>
    <Extension Category="windows.activatableClass.inProcessServer" />
    <uap4:Extension Category="windows.sharedFonts" />
  </Extensions>
  <Capabilities>
    <Capability Name="internetClient" />
    <rescap:Capability Name="runFullTrust" />
    <DeviceCapability Name="microphone" />
    <uap4:CustomCapability Name="microsoft.firmwareRead_cw5n1h2txyewy" />
  </Capabilities>
</Package>`;

describe("parseAppxManifest", () => {
  it("parses identity, properties, dependencies, applications, and namespaced capabilities", () => {
    const result = parseAppxManifest(SAMPLE_MSIX_MANIFEST);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.schemaNamespace).toBe(
      "http://schemas.microsoft.com/appx/manifest/foundation/windows10",
    );
    expect(result.value.identity).toEqual({
      name: "Contoso.SampleApp",
      publisher: "CN=Contoso",
      version: "1.2.3.4",
      processorArchitecture: "x64",
      resourceId: "en-US",
    });
    expect(result.value.properties).toEqual({
      displayName: "Contoso Sample",
      publisherDisplayName: "Contoso Inc.",
      logo: "Assets\\StoreLogo.png",
    });
    expect(result.value.dependencies).toEqual({
      targetDeviceFamilies: [
        {
          name: "Windows.Desktop",
          minVersion: "10.0.17763.0",
          maxVersionTested: "10.0.22621.0",
        },
      ],
      packageDependencies: [
        {
          name: "Microsoft.VCLibs.140.00",
          publisher: "CN=Microsoft Corporation",
          minVersion: "14.0.30704.0",
        },
      ],
    });
    expect(result.value.applications).toEqual([
      {
        id: "App",
        executable: "Contoso.exe",
        entryPoint: "Windows.FullTrustApplication",
        extensions: [
          {
            category: "windows.protocol",
            executable: null,
            entryPoint: null,
            namespacePrefix: "uap",
            namespaceUri: "http://schemas.microsoft.com/appx/manifest/uap/windows10",
          },
          {
            category: "windows.appExecutionAlias",
            executable: "Contoso.exe",
            entryPoint: "Windows.FullTrustApplication",
            namespacePrefix: "uap5",
            namespaceUri: "http://schemas.microsoft.com/appx/manifest/uap/windows10/5",
          },
        ],
      },
    ]);
    expect(result.value.extensions).toEqual([
      {
        category: "windows.activatableClass.inProcessServer",
        executable: null,
        entryPoint: null,
        namespacePrefix: null,
        namespaceUri:
          "http://schemas.microsoft.com/appx/manifest/foundation/windows10",
      },
      {
        category: "windows.sharedFonts",
        executable: null,
        entryPoint: null,
        namespacePrefix: "uap4",
        namespaceUri: "http://schemas.microsoft.com/appx/manifest/uap/windows10/4",
      },
    ]);
    expect(result.value.capabilities).toEqual([
      {
        kind: "capability",
        name: "internetClient",
        namespacePrefix: null,
        namespaceUri:
          "http://schemas.microsoft.com/appx/manifest/foundation/windows10",
      },
      {
        kind: "capability",
        name: "runFullTrust",
        namespacePrefix: "rescap",
        namespaceUri:
          "http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities",
      },
      {
        kind: "deviceCapability",
        name: "microphone",
        namespacePrefix: null,
        namespaceUri:
          "http://schemas.microsoft.com/appx/manifest/foundation/windows10",
      },
      {
        kind: "customCapability",
        name: "microsoft.firmwareRead_cw5n1h2txyewy",
        namespacePrefix: "uap4",
        namespaceUri: "http://schemas.microsoft.com/appx/manifest/uap/windows10/4",
      },
    ]);
  });

  it("supports legacy 2010 AppxManifest schema", () => {
    const legacy = `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/2010/manifest">
  <Identity Name="Legacy.App" Publisher="CN=Legacy" Version="1.0.0.0" />
</Package>`;
    const result = parseAppxManifest(legacy);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.identity.processorArchitecture).toBeNull();
    expect(result.value.extensions).toEqual([]);
    expect(result.value.applications).toEqual([]);
    expect(result.value.capabilities).toEqual([]);
  });

  it("ignores unknown and prototype-named elements under Capabilities", () => {
    const manifest = `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10" xmlns:extra="https://example.com/extra">
  <Identity Name="Real.App" Publisher="CN=Real" Version="1.0.0.0" />
  <Capabilities>
    <extra:constructor Name="extra" />
    <extra:toString />
    <Capability Name="internetClient" />
  </Capabilities>
</Package>`;
    const result = parseAppxManifest(manifest);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.capabilities).toEqual([
      {
        kind: "capability",
        name: "internetClient",
        namespacePrefix: null,
        namespaceUri:
          "http://schemas.microsoft.com/appx/manifest/foundation/windows10",
      },
    ]);
  });

  it("ignores foreign-namespace Identity elements", () => {
    const foreign = `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10" xmlns:other="https://example.com/other">
  <other:Identity Name="Spoofed" Publisher="CN=Spoof" Version="9.9.9.9" />
  <Identity Name="Real.App" Publisher="CN=Real" Version="1.0.0.0" />
</Package>`;
    const result = parseAppxManifest(foreign);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.identity.name).toBe("Real.App");
  });

  it("rejects malformed XML and DOCTYPE declarations", () => {
    const unclosed = parseAppxManifest("<Package>");
    expect(unclosed.ok).toBe(false);
    if (!unclosed.ok) {
      expect(unclosed.error.message).toMatch(/XML is not well-formed/i);
    }

    const withDoctype = parseAppxManifest(
      `<!DOCTYPE Package [<!ENTITY x "boom">]><Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"/>`,
    );
    expect(withDoctype.ok).toBe(false);
    if (!withDoctype.ok) {
      expect(withDoctype.error.message).toMatch(/XML document types are unsupported/i);
    }
  });

  it("rejects unrecognized namespaces, missing Identity, and incomplete records", () => {
    const wrongNs = parseAppxManifest(
      `<Package xmlns="https://example.com/not-appx"><Identity Name="A" Publisher="CN=A" Version="1.0.0.0"/></Package>`,
    );
    expect(wrongNs.ok).toBe(false);
    if (!wrongNs.ok) {
      expect(wrongNs.error.message).toMatch(/Unrecognized AppxManifest\.xml schema namespace/i);
    }

    const missingId = parseAppxManifest(
      `<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Properties/></Package>`,
    );
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) {
      expect(missingId.error.message).toMatch(/missing <Identity>/i);
    }

    const missingVer = parseAppxManifest(
      `<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Identity Name="A" Publisher="CN=A"/></Package>`,
    );
    expect(missingVer.ok).toBe(false);
    if (!missingVer.ok) {
      expect(missingVer.error.message).toMatch(/requires Name, Publisher, and Version/i);
    }

    const incompleteCap = parseAppxManifest(
      `<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Identity Name="A" Publisher="CN=A" Version="1.0.0.0"/><Capabilities><Capability /></Capabilities></Package>`,
    );
    expect(incompleteCap.ok).toBe(false);
    if (!incompleteCap.ok) {
      expect(incompleteCap.error.message).toMatch(/missing required Name attribute/i);
    }

    const incompleteCustomCap = parseAppxManifest(
      `<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10" xmlns:uap4="http://schemas.microsoft.com/appx/manifest/uap/windows10/4"><Identity Name="A" Publisher="CN=A" Version="1.0.0.0"/><Capabilities><uap4:CustomCapability /></Capabilities></Package>`,
    );
    expect(incompleteCustomCap.ok).toBe(false);
    if (!incompleteCustomCap.ok) {
      expect(incompleteCustomCap.error.message).toMatch(/<CustomCapability> is missing required Name attribute/i);
    }

    const incompletePkgExt = parseAppxManifest(
      `<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Identity Name="A" Publisher="CN=A" Version="1.0.0.0"/><Extensions><Extension /></Extensions></Package>`,
    );
    expect(incompletePkgExt.ok).toBe(false);
    if (!incompletePkgExt.ok) {
      expect(incompletePkgExt.error.message).toMatch(/<Extension> is missing required Category attribute/i);
    }
  });
});
