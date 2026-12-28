import {
  rootTokenSchema,
  type WebPageInspection,
} from "../domain/browserObservationSchemas.js";
import { optionalCdpCommand } from "./CdpOptionalCommand.js";
import type { CdpConnection } from "./CdpConnection.js";

export const captureDesignTokens = async (
  context: {
    readonly connection: CdpConnection;
    readonly sessionId: string | undefined;
    readonly signal?: AbortSignal;
  },
  limitations: string[],
): Promise<WebPageInspection["design_tokens"]> => {
  if (!(await optionalCdpCommand(context, "DOM.enable", {}, limitations)).ok)
    return;
  if (!(await optionalCdpCommand(context, "CSS.enable", {}, limitations)).ok)
    return;
  const document = await optionalCdpCommand(
    context,
    "DOM.getDocument",
    { depth: 0 },
    limitations,
  );
  if (!document.ok) return;
  const root = await optionalCdpCommand(
    context,
    "DOM.querySelector",
    {
      nodeId: document.value.root.nodeId,
      selector: ":root",
    },
    limitations,
  );
  if (!root.ok) return;
  if (root.value.nodeId === 0) {
    limitations.push(
      "No document root was available for CSS custom properties.",
    );
    return;
  }
  const styles = await optionalCdpCommand(
    context,
    "CSS.getComputedStyleForNode",
    { nodeId: root.value.nodeId },
    limitations,
  );
  if (!styles.ok) return;
  const properties: { name: string; value: string }[] = [];
  let omitted = 0;
  for (const { name, value } of styles.value.computedStyle) {
    if (!name.startsWith("--")) continue;
    if (properties.length >= 256 || name.length > 128 || value.length > 64) {
      omitted++;
      continue;
    }
    const token = rootTokenSchema.safeParse({ name, value: value.trim() });
    if (token.success) properties.push(token.data);
    else omitted++;
  }
  if (omitted)
    limitations.push(
      "Some root custom properties exceeded the inventory limits or had unsupported names or values.",
    );
  return { root_custom_properties: properties, omitted };
};
