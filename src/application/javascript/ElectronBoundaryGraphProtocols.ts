import { javascriptSourceRangeKey } from "../../domain/javascript/javascriptSourceCoordinates.js";
import type { ElectronProtocolFinding } from "../../domain/javascript/electronStaticAnalysisTypes.js";
import {
  artifactLocalIdentity,
  type JavaScriptArtifactGraphContext,
} from "./JavaScriptArtifactGraphContext.js";
import {
  addElectronInferenceEdge,
  electronFindingEvidence,
  electronFindingSourceNode,
  electronObservationIdentity,
  electronGraphFiles,
  type ElectronFindingInput,
} from "./ElectronBoundaryGraphContext.js";

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/u;

const REGISTRATION_LIMITATION =
  "A registration call is present in source; successful registration, control-flow reachability and operating-system or session routing are not established.";

export const addElectronProtocolBoundaries = (
  context: JavaScriptArtifactGraphContext,
): void => {
  for (const { file, javascript, coverage } of electronGraphFiles(context)) {
    for (const value of javascript.electron.protocols)
      addProtocolRegistration({ context, file, value, coverage });
  }
};

const addProtocolRegistration = (
  input: ElectronFindingInput<ElectronProtocolFinding>,
): void => {
  const { context, file, value, coverage } = input;
  const source = electronFindingSourceNode(context, file, value);
  if (source === undefined) return;
  const literal = value.scheme.status === "literal";
  const raw = value.scheme.value;
  // RFC 3986: ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ).
  const scheme =
    literal && typeof raw === "string" && URL_SCHEME.test(raw)
      ? raw.toLowerCase()
      : null;
  const invalid = literal && scheme === null;
  const facts = {
    scheme,
    scheme_expression: value.scheme.expression,
    scheme_literal: literal ? raw : null,
    resolution:
      scheme !== null ? "literal" : invalid ? "invalid-literal" : "dynamic",
    api: value.api,
    role: value.role,
    session: value.session,
    enabled_privileges: value.enabled_privileges,
    ...(value.loader_authority === "candidate"
      ? { loader_authority: "candidate" }
      : {}),
  };
  const limitations =
    scheme !== null
      ? [REGISTRATION_LIMITATION]
      : invalid
        ? [
            REGISTRATION_LIMITATION,
            "The scheme argument is a literal that is not a valid URL scheme, so no URL can target it as written.",
          ]
        : [
            REGISTRATION_LIMITATION,
            "The scheme expression is dynamic; its runtime value remains unknown.",
          ];
  const node = context.accumulator.addNode({
    kind: "url-scheme",
    identity:
      scheme === null || value.loader_authority === "candidate"
        ? artifactLocalIdentity(
            file.sha256,
            value.loader_authority === "candidate"
              ? "electron-candidate-url-scheme"
              : "electron-dynamic-url-scheme",
            `${file.path}:${value.api}:${javascriptSourceRangeKey(value.location)}`,
          )
        : electronObservationIdentity(
            context,
            "electron-url-scheme",
            `literal:${scheme}`,
          ),
    observations: [
      {
        label: scheme ?? value.scheme.expression ?? String(value.scheme.value),
        properties: facts,
        evidence: electronFindingEvidence(
          {
            sha256: file.sha256,
            path: file.path,
            range: value.location,
            operation: "observe-protocol-registration",
            coverage,
            limitations,
          },
          value.loader_authority,
        ),
      },
    ],
  });
  addElectronInferenceEdge(context, {
    source,
    target: node,
    file,
    range: value.location,
    coverage,
    relation: value.role === "privileged-scheme" ? "exposes" : "handles",
    operation: "map-protocol-registration",
    loaderAuthority: value.loader_authority,
    properties: facts,
    limitations,
  });
};
