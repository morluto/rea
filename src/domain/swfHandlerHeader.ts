import type { Budget } from "./budget.js";
import type { SwfScriptMetadata } from "./formatMetadata/swfMetadata.js";

const specialKeys = new Map([
  [1, "<Left>"],
  [2, "<Right>"],
  [3, "<Home>"],
  [4, "<End>"],
  [5, "<Insert>"],
  [6, "<Delete>"],
  [8, "<Backspace>"],
  [13, "<Enter>"],
  [14, "<Up>"],
  [15, "<Down>"],
  [16, "<PageUp>"],
  [17, "<PageDown>"],
  [18, "<Tab>"],
  [19, "<Escape>"],
  [32, "<Space>"],
]);

const mouseEvents = new Set([
  "press",
  "release",
  "releaseOutside",
  "rollOver",
  "rollOut",
  "dragOver",
  "dragOut",
]);

export const addHandlerHeader = (
  metadata: SwfScriptMetadata,
  version: number,
  budget: Budget,
): void => {
  const { button, clip } = metadata;
  const handler = button ?? clip;
  if (!handler) return;
  if (clip && clip.event_flags <= 0x1ff) {
    const event = clip.events[0];
    if (
      clip.events.length === 1 &&
      event &&
      budget.tryCharge("onClipEvent ()".length + event.length)
    )
      metadata.handler_header = `onClipEvent (${event})`;
    return;
  }
  const events: string[] = [];
  for (const event of handler.events) {
    if (event === "keyPress") continue;
    if (!mouseEvents.has(event)) return;
    events.push(event);
  }
  const code = handler.key_code;
  if (code !== null) {
    if (version < 4) return;
    const key =
      code > 32 && code <= 126
        ? String.fromCharCode(code)
        : specialKeys.get(code);
    if (!key) return;
    events.push("keyPress " + JSON.stringify(key));
  }
  if (!events.length) return;
  const bytes = events.reduce(
    (n, event) => n + event.length + 2,
    "on ()".length - 2,
  );
  if (budget.tryCharge(bytes))
    metadata.handler_header = `on (${events.join(", ")})`;
};
