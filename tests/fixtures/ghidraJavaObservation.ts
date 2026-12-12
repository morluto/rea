import type { GhidraJavaObservation } from "../../src/ghidra/GhidraJavaProbe.js";

/** A supported fixture JDK for tests that use the current host platform. */
export const ghidraJavaObservation = (): GhidraJavaObservation => ({
  osArch: process.arch === "arm64" ? "aarch64" : "amd64",
  osName:
    process.platform === "darwin"
      ? "Mac OS X"
      : process.platform === "win32"
        ? "Windows 11"
        : "Linux",
  version: "25.0.1",
  major: 25,
  home: "/fixture/jdk",
  bits: 64,
  runtime: "jdk",
});
