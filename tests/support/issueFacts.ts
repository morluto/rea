import type { z } from "zod";

export const issueFacts = (error: z.ZodError | undefined): string[] =>
  (error?.issues ?? []).map((issue) => {
    const keys = issue.code === "unrecognized_keys" ? issue.keys : [];
    const path = [...issue.path, ...keys].join(".");
    const constraint =
      issue.code === "custom" ? issue.params?.["constraint"] : undefined;
    return typeof constraint === "string" ? `${path}#${constraint}` : path;
  });

export const refusedAt = (schema: z.ZodType, value: unknown): string[] => {
  const { error } = schema.safeParse(value);
  return error === undefined ? [] : issueFacts(error);
};
