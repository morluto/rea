export const spawnFailure = (code: string, command = "provider"): Error =>
  Object.assign(new Error(`spawn ${command} ${code}`), {
    code,
    syscall: `spawn ${command}`,
    path: command,
  });
