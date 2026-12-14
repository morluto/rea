import { runtimeArtifactMemberCount } from "./artifactMemberCount.js";
import {
  resolveProducerOutputBytes,
  producerOutputBytesLimit,
} from "./producerOutputBytes.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  ROKU_PACKAGE_BUDGETS,
  type InspectRokuPackageInput,
  type ResolvedRokuPackageInput,
} from "../domain/roku/rokuPackage.js";

/** Resolve caller selections and the accepted operation's settings once, before a file is read. */
export const resolveRokuPackageBudgets = (
  input: InspectRokuPackageInput,
  selected: Partial<InspectRokuPackageInput>,
  environment: Readonly<Record<string, string | undefined>>,
): Result<ResolvedRokuPackageInput, ConfigurationError> => {
  const countBounds = ROKU_PACKAGE_BUDGETS.max_entries;
  const reportBounds = ROKU_PACKAGE_BUDGETS.max_report_bytes;
  let count = {
    value: input.max_entries,
    source: "request" as "default" | "setting" | "runtime" | "request",
  };
  if (selected.max_entries === undefined) {
    try {
      const inherited = runtimeArtifactMemberCount(environment);
      count = {
        value:
          inherited.source === "default"
            ? countBounds.default_value
            : Math.min(inherited.value, countBounds.maximum),
        source: inherited.source,
      };
    } catch (cause) {
      if (cause instanceof ConfigurationError) return err(cause);
      throw cause;
    }
  }
  const report = resolveProducerOutputBytes(
    selected.max_report_bytes,
    environment,
    {
      defaultValue: reportBounds.default_value,
      maximum: reportBounds.maximum,
    },
  );
  if (!report.ok) return report;
  const reportValue = Math.max(reportBounds.minimum, report.value.value);
  const budgetLimits: NonNullable<ResolvedRokuPackageInput["budgetLimits"]> =
    {};
  if (count.source === "runtime" || count.source === "setting")
    budgetLimits.max_entries = {
      ...analysisSettingLimit(
        "artifact.member_count",
        count.value,
        count.source,
      ),
      parameter: "max_entries",
      minimum: countBounds.minimum,
      maximum: countBounds.maximum,
    };
  if (report.value.source === "runtime" || report.value.source === "setting")
    budgetLimits.max_report_bytes = {
      ...producerOutputBytesLimit(
        { ...report.value, value: reportValue },
        reportBounds.maximum,
      ),
      parameter: "max_report_bytes",
      minimum: reportBounds.minimum,
    };
  return ok({
    ...input,
    max_entries: count.value,
    max_report_bytes: reportValue,
    budgetLimits,
  });
};
