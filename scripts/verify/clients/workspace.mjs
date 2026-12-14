/** Initialize the verifier's already-prepared workspace using its command owner. */
export async function initializeClientVerifierRepository(commands, workspace) {
  await commands.exec("git", ["init", "--quiet", workspace], {
    timeout: 30_000,
    stdin: "pipe",
  });
}
