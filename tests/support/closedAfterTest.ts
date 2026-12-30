import { onTestFinished } from "vitest";

export const closedAfterTest = <Resource extends { close(): Promise<unknown> }>(
  resource: Resource,
): Resource => {
  onTestFinished(async () => {
    await resource.close();
  });
  return resource;
};
