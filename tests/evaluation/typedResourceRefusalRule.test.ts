import { createRuleTester } from "../support/createRuleTester.js";
import rule from "../../scripts/lint/rules/typed-resource-refusal.mjs";

const construct = (options: string) =>
  `new AnalysisResourceConstraintError("op", "memory", "reason", null${options});`;

createRuleTester().run("typed-resource-refusal", rule, {
  valid: [
    construct(', fixedAllowanceOptions("The allowance", "count")'),
    construct(
      ', { cause, ...fixedAllowanceOptions("The allowance", "count") }',
    ),
    construct(", { limit: analysisSettingLimit(setting, value, source) }"),
    construct(', { remediationAction: "Raise the setting." }'),
    construct(", { retryable: true, measuredExhaustion: true }"),
    construct(", { cause, hostCapacity }"),
    construct(", recovery"),
    'new AnalysisInputError("op", { cause });',
  ],
  invalid: [
    {
      code: construct("") + construct(""),
      errors: [{ messageId: "untyped" }, { messageId: "untyped" }],
    },
    { code: construct(""), errors: [{ messageId: "untyped" }] },
    { code: construct(", { cause }"), errors: [{ messageId: "untyped" }] },
    {
      code: construct(", { retryable: false, diagnostics: {} }"),
      errors: [{ messageId: "untyped" }],
    },
  ],
});
