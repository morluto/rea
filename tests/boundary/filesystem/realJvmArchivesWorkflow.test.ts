import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

it("runs real JVM archive checks for changes to debug metadata and manifest owners", async () => {
  const source = await readFile(
    new URL(
      "../../../.github/workflows/real-jvm-archives.yml",
      import.meta.url,
    ),
    "utf8",
  );
  const workflow = z
    .object({
      on: z.object({ pull_request: z.object({ paths: z.array(z.string()) }) }),
    })
    .parse(parse(source));
  const paths = workflow.on.pull_request.paths;
  const changed = [
    "src/application/java/JvmDebugMetadataService.ts",
    "src/cli/jvmDebugMetadataCommands.ts",
    "src/composition/jvmDebugMetadata.ts",
    "src/contracts/java/jvmDebugMetadataToolContracts.ts",
    "src/contracts/java/mavenGradleMetadataToolContracts.ts",
    "src/resources/ZipArtifactReader.ts",
    "src/resources/zipJarManifest.ts",
    "src/artifacts/ZipArtifactReader.test.ts",
  ];
  expect(
    changed.filter((path) =>
      paths.some((pattern) => posix.matchesGlob(path, pattern)),
    ),
  ).toEqual([
    "src/application/java/JvmDebugMetadataService.ts",
    "src/cli/jvmDebugMetadataCommands.ts",
    "src/composition/jvmDebugMetadata.ts",
    "src/contracts/java/jvmDebugMetadataToolContracts.ts",
    "src/resources/ZipArtifactReader.ts",
    "src/resources/zipJarManifest.ts",
  ]);
});
