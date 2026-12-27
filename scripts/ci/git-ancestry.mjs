import { execFileSync } from "node:child_process";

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
