import { Budget } from "../domain/budget.js";
import {
  MAVEN_GRADLE_REPORT_LIMIT_BOUNDS,
  mavenPropertyOccurrences,
  type MavenGradleDependency,
  type MavenGradleUnresolved,
} from "../domain/java/mavenGradleMetadata.js";
import { metadataReportLimit } from "./MavenGradleMetadata.errors.js";

type GradleVersion = NonNullable<MavenGradleDependency["gradle_version"]>;
type FieldValue = readonly [
  MavenGradleUnresolved["field"],
  string | null | GradleVersion,
];

function* fieldReferences(value: FieldValue[1]): Generator<string, void> {
  if (value === null || typeof value === "string") {
    yield* mavenPropertyOccurrences(value);
    return;
  }
  yield* mavenPropertyOccurrences(value.requires);
  yield* mavenPropertyOccurrences(value.strictly);
  yield* mavenPropertyOccurrences(value.prefers);
  for (const rejected of value.rejects)
    yield* mavenPropertyOccurrences(rejected);
}

export class MavenGradleUnresolvedCollector {
  readonly #records: MavenGradleUnresolved[] = [];
  readonly #budget: Budget;

  constructor(
    maximum: number = MAVEN_GRADLE_REPORT_LIMIT_BOUNDS.unresolved_records
      .default_value,
  ) {
    this.#budget = new Budget(maximum);
  }

  #reserve(): void {
    this.#budget.charge(1, () =>
      metadataReportLimit(
        "unresolved_records",
        this.#budget.maximum,
        this.#budget.used + 1,
      ),
    );
  }

  properties(
    fields: readonly FieldValue[],
    owner: MavenGradleUnresolved["owner"],
    index: number | null,
  ): void {
    for (const [field, value] of fields) {
      const seen = new Set<string>();
      for (const reference of fieldReferences(value)) {
        if (seen.has(reference)) continue;
        this.#reserve();
        seen.add(reference);
        this.#records.push({
          kind: "property",
          reference,
          field,
          owner,
          index,
        });
      }
    }
  }

  coordinates(
    coordinates: {
      readonly group_id: string | null;
      readonly artifact_id: string | null;
      readonly version: string | null;
    },
    owner: MavenGradleUnresolved["owner"],
    index: number | null,
    parentPresent: boolean,
    gradleVersion?: GradleVersion,
  ): void {
    const fields = [
      ["group_id", coordinates.group_id],
      ["artifact_id", coordinates.artifact_id],
      ["version", coordinates.version, gradleVersion],
    ] as const;
    for (const [field, value, selectors] of fields) {
      if (value === null) {
        const inherited =
          parentPresent && owner === "project" && field !== "artifact_id";
        this.#reserve();
        this.#records.push({
          kind: inherited ? "parent-coordinate" : "missing-coordinate",
          reference: inherited ? `parent.${field}` : `${owner}.${field}`,
          field,
          owner,
          index,
        });
      }
      const declaration = selectors ?? value;
      if (declaration !== null)
        this.properties([[field, declaration]], owner, index);
    }
  }

  finish(): MavenGradleUnresolved[] {
    return this.#records;
  }
}
