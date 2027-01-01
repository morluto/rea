import { z } from "zod";

import { getEvidenceInputContract } from "../domain/evidenceInputContract.js";

const registrations = new WeakMap<object, z.ZodType>();

export const registerToolInput = <T extends object>(
  input: T,
  schema: z.ZodType,
): T => {
  registrations.set(input, schema);
  return input;
};

export const toolInputRegistration = (input: unknown) => {
  if (input instanceof z.ZodType)
    return { schema: input, canReferenceEvidence: false };
  if (typeof input !== "object" || input === null) return undefined;
  const schema = registrations.get(input);
  return schema === undefined
    ? undefined
    : {
        schema,
        canReferenceEvidence:
          getEvidenceInputContract(schema).hasEvidenceReferenceAlternative,
      };
};
