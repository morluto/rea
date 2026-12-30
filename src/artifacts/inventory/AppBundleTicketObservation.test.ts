import { expect, it } from "vitest";

import { AppBundleTicketObservation } from "./AppBundleTicketObservation.js";

it.each([
  ["Contents", "contents"],
  ["contents", "Contents"],
])("keeps the app layout when a volume lists %s before %s", (...names) => {
  const observation = new AppBundleTicketObservation();
  for (const path of names)
    observation.observe(
      { path, kind: path === "Contents" ? "directory" : "file" },
      undefined,
    );
  expect(observation.metadata()).toEqual({
    kind: "macos-app",
    stapled_ticket: { status: "not-stapled" },
  });
});
