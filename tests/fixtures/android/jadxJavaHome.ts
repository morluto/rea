import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const createFakeJdk = async (
  root: string,
  { major = 21, compiler = true }: { major?: number; compiler?: boolean } = {},
): Promise<string> => {
  const javaHome = join(root, compiler ? "fake-jdk" : "fake-jre");
  const bin = join(javaHome, "bin");
  const java = join(bin, "java");
  const modules = compiler ? `\\njdk.compiler@${String(major)}` : "";
  await mkdir(bin, { recursive: true });
  await writeFile(
    java,
    `#!/bin/sh\nprintf 'java.base@${String(major)}${modules}\\n'\n`,
  );
  await chmod(java, 0o700);
  return javaHome;
};
