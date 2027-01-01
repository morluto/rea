import { expect, it } from "vitest";

import { SESSION_TOOL_CONTRACTS } from "../../../src/contracts/sessionToolContracts.js";
import { toolInputRegistration } from "../../../src/server/evidenceInputRegistration.js";
import {
  applicationToolRegistrationOptions,
  toolRegistrationOptions,
} from "../../../src/server/toolRegistrationOptions.js";

it("keeps the Evidence schema and validates frames only for SDK admission", async () => {
  const contract = SESSION_TOOL_CONTRACTS.find(
    ({ name }) => name === "build_call_path",
  );
  if (contract?.name !== "build_call_path")
    throw new Error("Expected the build_call_path contract");
  const registration = toolRegistrationOptions(contract);
  const sdk = registration.inputSchema["~standard"];
  const source = Object.defineProperty({}, "normalized_result", {
    enumerable: true,
    get: () => {
      throw new Error("SDK must not clone the unadmitted payload");
    },
  });
  const input = {
    functions: [source],
    start: { address: "0x1000" },
    goal: { address: "0x1001" },
  };
  const validated = await sdk.validate(input);
  if (validated.issues !== undefined) throw new Error("valid frame rejected");
  expect(validated.value.functions[0]).toBe(source);
  const malformed = { ...input, start: { address: 1 } };
  const invalid = await sdk.validate(malformed);
  expect(invalid.issues).toEqual([
    expect.objectContaining({ path: ["start", "address"] }),
  ]);

  const application = applicationToolRegistrationOptions(contract);
  const deferred = application.inputSchema["~standard"];
  expect(deferred.vendor).toBe("rea-application");
  expect(sdk.vendor).toBe(contract.inputSchema["~standard"].vendor);
  const settings = { target: "draft-2020-12" } as const;
  expect(deferred.jsonSchema.input(settings)).toEqual(
    sdk.jsonSchema.input(settings),
  );
  const admitted = await deferred.validate(malformed);
  if (admitted.issues !== undefined)
    throw new Error("application admission rejected the raw input");
  expect(admitted.value).toBe(malformed);
  for (const { inputSchema } of [registration, application]) {
    const registered = toolInputRegistration(inputSchema);
    expect(registered?.schema).toBe(contract.inputSchema);
    expect(registered?.canReferenceEvidence).toBe(true);
  }
});
