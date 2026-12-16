import { analysisViewRequestSchema } from "../../src/domain/analysisView/analysisViewRequest.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { compareEnvironment } from "../../src/application/environment/environmentCompare.js";
import { inspectAnalysisViewValidated } from "../../src/application/analysisView/AnalysisViewService.js";
import {
  loadEnvironmentSource,
  type EnvironmentSource,
} from "../../src/application/environment/environmentSource.js";
import {
  loadEnvironmentState,
  prepareServedState,
  type EnvironmentState,
  type PreparedState,
} from "../../src/application/environment/environmentState.js";
import type { Evidence } from "../../src/domain/evidence.js";
import {
  analysisViewCaptureEvidence,
  environmentManifestCaptureFixture,
  environmentStateCaptureFixture,
  timedCaptureEvidence,
  type TimedCaptureRow,
} from "./analysisView.js";

export const ALL_TEMPLATE_RULES = [
  "after-uid-literal",
  "opaque-token",
  "sibling-variance",
] as const;

export interface EnvironmentServeFixture {
  readonly manifest: Evidence;
  readonly capture: Evidence;
}

export const environmentServeFixture = (
  templateRules: readonly (typeof ALL_TEMPLATE_RULES)[number][] = ALL_TEMPLATE_RULES,
): EnvironmentServeFixture => {
  const capture = analysisViewCaptureEvidence(
    environmentManifestCaptureFixture(),
  );
  const manifest = inspectAnalysisViewValidated({
    source: { kind: "inline", evidence: capture },
    view: analysisViewRequestSchema.parse({
      kind: "environment-manifest",
      template_rules: [...templateRules],
    }),
  });
  if (!manifest.ok) throw manifest.error;
  return { manifest: manifest.value, capture };
};

export const environmentServeSource = (
  fixture: EnvironmentServeFixture = environmentServeFixture(),
): EnvironmentSource => {
  const source = loadEnvironmentSource(fixture.manifest, fixture.capture);
  if (!source.ok) throw source.error;
  return source.value;
};

export const environmentServeServed = async (
  fixture: EnvironmentServeFixture = environmentServeFixture(),
): Promise<{
  readonly source: EnvironmentSource;
  readonly served: PreparedState;
}> => {
  const source = environmentServeSource(fixture);
  return {
    source,
    served: await prepareServedState(source, fixture.capture),
  };
};

export interface EnvironmentServeFiles {
  readonly manifestPath: string;
  readonly capturePath: string;
}

export const environmentExportArguments = (
  { manifestPath, capturePath }: EnvironmentServeFiles,
  directory: string,
  ...options: string[]
): string[] => [
  "environment-export",
  manifestPath,
  "--evidence",
  capturePath,
  directory,
  ...options,
  "--json",
];

export const writeEnvironmentServeFiles = async (
  root: string,
  fixture: EnvironmentServeFixture = environmentServeFixture(),
): Promise<EnvironmentServeFiles> => {
  const manifestPath = join(root, "manifest.json");
  const capturePath = join(root, "capture.json");
  await Promise.all([
    writeFile(manifestPath, JSON.stringify(fixture.manifest)),
    writeFile(capturePath, JSON.stringify(fixture.capture)),
  ]);
  return { manifestPath, capturePath };
};

export const environmentServeSourceWithBody = (
  bodyText: string | null,
  contentType: string | null,
): EnvironmentSource => {
  const source = environmentServeSource();
  const users = source.manifest.tools.find(
    (tool) => tool.name === "get_users_by_id",
  );
  if (users === undefined) throw new Error("Missing users fixture");
  const ordinal = users.record_ordinals[0] ?? 0;
  const exchange = {
    ordinal,
    path: "/api/users/2",
    query: null,
    status: 200,
    contentType,
    bodyText,
  };
  return { ...source, exchanges: new Map([[ordinal, exchange]]) };
};

export interface EnvironmentStateServeFixture extends EnvironmentServeFixture {
  readonly state: Evidence;
}

export const environmentStateServeFixture = (
  capture: Evidence = analysisViewCaptureEvidence(
    environmentStateCaptureFixture(),
  ),
): EnvironmentStateServeFixture => {
  const project = (kind: "environment-manifest" | "environment-state") => {
    const projected = inspectAnalysisViewValidated({
      source: { kind: "inline", evidence: capture },
      view: analysisViewRequestSchema.parse({
        kind,
        template_rules: [...ALL_TEMPLATE_RULES],
      }),
    });
    if (!projected.ok) throw projected.error;
    return projected.value;
  };
  return {
    manifest: project("environment-manifest"),
    capture,
    state: project("environment-state"),
  };
};

export const environmentStateServeInputs = (
  fixture: EnvironmentStateServeFixture = environmentStateServeFixture(),
): { readonly source: EnvironmentSource; readonly state: EnvironmentState } => {
  const source = environmentServeSource(fixture);
  const state = loadEnvironmentState(fixture.state, source);
  if (!state.ok) throw state.error;
  return { source, state: state.value };
};

export const compareRows = async (
  recorded: readonly TimedCaptureRow[],
  probe: readonly TimedCaptureRow[],
) => {
  const capture = timedCaptureEvidence(recorded);
  const fixture = environmentStateServeFixture(capture);
  const report = await compareEnvironment({
    source: environmentServeSource(fixture),
    captureValue: capture,
    probes: [{ label: "probe", value: timedCaptureEvidence(probe) }],
    operation: "environment-compare",
  });
  if (!report.ok) throw report.error;
  return report.value.probes[0]!;
};
