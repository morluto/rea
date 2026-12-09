import { Ajv, type Options } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";

export const drafts = ["draft-2020-12", "draft-07"] as const;
type Draft = (typeof drafts)[number];
export const validatorFor = (
  target: Draft = "draft-2020-12",
  options: Options = {},
) =>
  target === "draft-2020-12"
    ? new Ajv2020({ strict: false, ...options })
    : new Ajv({ strict: false, ...options });

/** Count the actual serialized UTF-8 bytes independently of compaction. */
export const schemaBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), "utf8");
