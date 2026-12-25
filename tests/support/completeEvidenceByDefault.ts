import type { Client } from "@modelcontextprotocol/client";

import { isAgentBudgetOperation } from "../../src/domain/analysisView/retainedViewOperations.js";

export type TestDelivery = "completeEvidenceByDefault" | "budgeted";

export const testDeliveryEnvironment = (
  environment: NodeJS.ProcessEnv,
  delivery: TestDelivery | undefined,
): NodeJS.ProcessEnv => {
  if (delivery !== "budgeted") return environment;
  const { REA_AGENT_RESULT_BUDGET_BYTES: _seed, ...shipped } = environment;
  return shipped;
};

export const completeEvidenceArguments = (
  name: string,
  arguments_: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  if (!isAgentBudgetOperation(name)) return arguments_;
  const selected = arguments_ ?? {};
  return Object.hasOwn(selected, "detail") || Object.hasOwn(selected, "view")
    ? arguments_
    : { ...selected, detail: "complete" };
};

const applied = new WeakSet<Client>();

export const applyCompleteEvidenceByDefault = (
  client: Client,
  delivery: TestDelivery = "completeEvidenceByDefault",
): Client => {
  if (delivery === "budgeted" || applied.has(client)) return client;
  applied.add(client);
  const callTool = client.callTool.bind(client);
  client.callTool = ((params, ...rest) => {
    const arguments_ = completeEvidenceArguments(params.name, params.arguments);
    return callTool(
      arguments_ === undefined ? params : { ...params, arguments: arguments_ },
      ...rest,
    );
  }) as Client["callTool"];
  return client;
};
