export const MODULE_TEST_OWNERS = {
  "src/application/binaryDiagnostics/ElfDebugLinkService.ts": [
    "tests/acceptance/elfDebugLinkCli.test.ts",
  ],
  "tests/support/targetFailure/readers/*.ts": [
    "tests/acceptance/targetFailureConformance.test.ts",
  ],
  "src/artifacts/KubernetesAuditLogArtifactReader.ts": [
    "tests/acceptance/kubernetesAuditLogCli.test.ts",
  ],
  "src/domain/firmware/devicetreeParser.ts": [
    "tests/acceptance/devicetreeCli.test.ts",
  ],
  "src/native/debugMap/DelphiMapParser.ts": [
    "tests/acceptance/delphiMapCliMcp.test.ts",
  ],
  "src/application/wasm/WasmInterfaceComparisonService.ts": [
    "tests/acceptance/wasmInterfaceComparison.test.ts",
  ],
  "src/domain/managed/managedMemberPointers.ts": [
    "src/dotnet/ManagedMemberPointers.test.ts",
  ],
  "src/artifacts/ArArtifactReader.ts": [
    "tests/boundary/filesystem/arArchiveExtraction.test.ts",
    "tests/boundary/providers/native/artifactProvider.containerRegions.test.ts",
  ],
  "src/vsix/VsixPackageParser.ts": [
    "tests/acceptance/vsixPackageCli.test.ts",
    "tests/boundary/mcp/vsixPackageMcp.test.ts",
  ],
  "src/artifacts/tar/TarArtifactReader.ts": [
    "tests/boundary/mcp/tarArchiveMcp.test.ts",
    "tests/boundary/providers/native/artifactProvider.containerRegions.test.ts",
  ],
  "src/domain/zipPackageFormat.ts": [
    "tests/boundary/filesystem/artifactZipIntegrity.test.ts",
    "tests/boundary/filesystem/zipDetection.test.ts",
  ],
  "src/resources/ZipArtifactReader.ts": [
    "tests/boundary/filesystem/artifactZipIntegrity.test.ts",
  ],
  "src/resources/Zip64TailReader.ts": [
    "src/artifacts/Zip64TailCompatibility.test.ts",
    "src/artifacts/ZipArtifactReader.test.ts",
    "src/artifacts/ZipMemberRegion.test.ts",
    "tests/acceptance/artifactZipLeadingBytes.test.ts",
    "tests/acceptance/artifactZipOptionalZip64.test.ts",
    "tests/boundary/filesystem/artifactZipIntegrity.test.ts",
    "tests/boundary/filesystem/zip64LeadingBytes.test.ts",
    "tests/boundary/filesystem/zipArchiveContents.test.ts",
    "tests/boundary/providers/desktopEmptyZip.test.ts",
    "tests/boundary/providers/desktopZipComments.test.ts",
    "tests/boundary/providers/desktopZipPython.test.ts",
  ],
  "src/domain/il2cpp/il2cppMetadata.ts": [
    "tests/boundary/cli/artifactInputLimits.test.ts",
  ],
  "src/il2cpp/Il2cppMetadataProvider.ts": [
    "tests/boundary/cli/artifactInputLimits.test.ts",
  ],
  "src/resources/AsarHeader.ts": [
    "tests/boundary/filesystem/zipDetection.test.ts",
  ],
};
