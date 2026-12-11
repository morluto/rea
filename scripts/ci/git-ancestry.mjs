import { execFileSync } from "node:child_process";

/** Prove ancestry locally. An unavailable Git answer supplies no proof. */
export function isGitAncestor(ancestor, head, cwd) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, head], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}
