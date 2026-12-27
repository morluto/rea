import { lstat } from "node:fs/promises";
import { expect } from "vitest";

export const expectRemoved = async (
  path: string | undefined,
): Promise<void> => {
  if (path === undefined || path === "")
    throw new Error("expectRemoved needs a recorded path; none was recorded");
  await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
};
