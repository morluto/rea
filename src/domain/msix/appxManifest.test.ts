import { describe, expect, it } from "vitest";
import { parseAppxManifest } from "./appxManifest.js";

const SAMPLE_MSIX_MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<Package
  xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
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
  <Capabilities>
    <Capability Name="internetClient" />
    <rescap:Capability Name="runFullTrust" />
    <DeviceCapability Name="microphone" />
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
    expect(result.value.applications).toEqual([]);
    expect(result.value.capabilities).toEqual([]);
  });

  it("rejects malformed XML and DOCTYPE declarations", () => {
    expect(parseAppxManifest("<Package>").ok).toBe(false);
    const withDoctype = `<!DOCTYPE Package [<!ENTITY x "boom">]><Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"/>`;
    expect(parseAppxManifest(withDoctype).ok).toBe(false);
  });

  it("rejects unrecognized namespaces and missing Identity", () => {
    const wrongNs = `<Package xmlns="https://example.com/not-appx"><Identity Name="A" Publisher="CN=A" Version="1.0.0.0"/></Package>`;
    const missingId = `<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Properties/></Package>`;
    const missingVer = `<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Identity Name="A" Publisher="CN=A"/></Package>`;
    expect(parseAppxManifest(wrongNs).ok).toBe(false);
    expect(parseAppxManifest(missingId).ok).toBe(false);
    expect(parseAppxManifest(missingVer).ok).toBe(false);
  });
});
