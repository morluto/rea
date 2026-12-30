import { readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { z } from "zod";

import { safeParseJson } from "../domain/safeJson.js";

const manifestSchema = z.object({ version: z.string().min(1) });

export const installedFridaBindingVersion = async (
  base: string | URL = import.meta.url,
): Promise<string | null> => {
  try {
    const path = findPackageJSON("frida", base);
    if (path === undefined) return null;
    const decoded = safeParseJson(await readFile(path, "utf8"));
    const manifest = manifestSchema.safeParse(
      decoded.ok ? decoded.value : undefined,
    );
    return manifest.success ? manifest.data.version : null;
  } catch {
    return null;
  }
};
