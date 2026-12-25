import {
  qualifyJavaScriptLoaderEvidence,
  type ApplicationGraphEvidence,
} from "../../domain/javascript/javascriptApplicationEvidenceSchemas.js";
import {
  createJavaScriptApplicationEdge,
  createJavaScriptApplicationNode,
} from "../../domain/javascript/javascriptApplicationGraph.js";
import type {
  ApplicationEdge,
  ApplicationNode,
} from "../../domain/javascript/javascriptApplicationGraphSchemas.js";
import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";

/**
 * Own live construction nodes and deduplicate their evidence observations.
 * Consumers retain references but must not mutate the owned observations;
 * nodes() finalizes their canonical order before graph validation/output.
 */
export class JavaScriptArtifactGraphAccumulator {
  readonly #nodes = new Map<string, AccumulatedNode>();
  readonly #edges = new Map<string, ApplicationEdge>();

  constructor(
    private readonly loaderConditions: ReadonlyMap<
      string,
      { readonly sha256: string; readonly condition: string }
    > = new Map(),
  ) {}

  readonly #qualifyEvidence = (
    evidence: ApplicationGraphEvidence,
  ): ApplicationGraphEvidence => {
    if (
      !evidence.artifact.available ||
      !evidence.location.available ||
      (evidence.authority !== "ast-static-analysis" &&
        evidence.authority !== "static-relationship-inference")
    )
      return evidence;
    const location = evidence.location.value;
    const path =
      location.kind === "source-range"
        ? location.source
        : location.kind === "artifact-path"
          ? location.path
          : undefined;
    const origin =
      path === undefined ? undefined : this.loaderConditions.get(path);
    return origin?.sha256 === evidence.artifact.sha256
      ? qualifyJavaScriptLoaderEvidence(evidence, origin.condition)
      : evidence;
  };

  addNode<Input extends DisplayableNodeInput>(input: Input): ApplicationNode {
    const created = createJavaScriptApplicationNode(
      displayableNode(input),
      this.loaderConditions.size === 0 ? undefined : this.#qualifyEvidence,
    );
    const existing = this.#nodes.get(created.node_id);
    if (existing === undefined) {
      this.#nodes.set(created.node_id, {
        node: created,
        observationIndices: new Map(
          created.observations.map((observation, index) => [
            observation.observation_id,
            index,
          ]),
        ),
        dirty: false,
      });
      return created;
    }
    const observations = existing.node.observations;
    if (existing.observationIndices.size !== observations.length) {
      let retained = 0;
      for (const [index, observation] of observations.entries()) {
        if (
          existing.observationIndices.get(observation.observation_id) !== index
        )
          continue;
        observations[retained] = observation;
        existing.observationIndices.set(observation.observation_id, retained);
        retained += 1;
      }
      observations.length = retained;
    }
    for (const observation of created.observations) {
      const index = existing.observationIndices.get(observation.observation_id);
      if (index === undefined) {
        existing.observationIndices.set(
          observation.observation_id,
          observations.length,
        );
        observations.push(observation);
        existing.dirty = true;
      } else observations[index] = observation;
    }
    return existing.node;
  }

  addEdge(input: unknown): ApplicationEdge {
    const edge = createJavaScriptApplicationEdge(
      input,
      this.loaderConditions.size === 0 ? undefined : this.#qualifyEvidence,
    );
    this.#edges.set(edge.edge_id, edge);
    return edge;
  }

  nodes(): readonly ApplicationNode[] {
    return [...this.#nodes.values()].map((entry) => {
      if (entry.dirty) {
        entry.node.observations.sort((left, right) =>
          compareUnicodeCodePoints(left.observation_id, right.observation_id),
        );
        entry.observationIndices.clear();
        for (const [index, observation] of entry.node.observations.entries())
          entry.observationIndices.set(observation.observation_id, index);
        entry.dirty = false;
      }
      return entry.node;
    });
  }

  edges(): readonly ApplicationEdge[] {
    return [...this.#edges.values()];
  }
}

interface AccumulatedNode {
  readonly node: ApplicationNode;
  readonly observationIndices: Map<string, number>;
  dirty: boolean;
}

interface DisplayableNodeInput {
  readonly observations: readonly { readonly label: string | null }[];
}

const displayableNode = (
  input: DisplayableNodeInput,
): DisplayableNodeInput => ({
  ...input,
  observations: input.observations.map((observation) => ({
    ...observation,
    label: observation.label === "" ? null : observation.label,
  })),
});
