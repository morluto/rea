import type { z } from "zod";
import type {
  javascriptFactsViewRequestSchema,
  javascriptFactGroupsViewRequestSchema,
} from "../../domain/analysisView/javascriptFactsView.js";

export const packageFactsView = {
  kind: "javascript-facts",
  where: { kinds: ["package"], paths: ["package.json"] },
  property_keys: ["name", "version", "main"],
} as const satisfies z.input<typeof javascriptFactsViewRequestSchema>;

export const ipcChannelGroupsView = {
  kind: "javascript-fact-groups",
  where: { paths: ["preload.js"], kinds: ["ipc-channel"] },
  group_by: ["operation", "channel"],
} as const satisfies z.input<typeof javascriptFactGroupsViewRequestSchema>;
