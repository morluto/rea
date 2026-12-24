import {
  LINUX_SYSTEM_PS_LOCATIONS,
  PROCESS_INVENTORY_PS_ARGUMENTS,
} from "../../dist/process/systemPs.js";

export const ownershipPsExecutables = new Set(LINUX_SYSTEM_PS_LOCATIONS);

export const isOwnershipPsExecution = (
  line,
  executables = ownershipPsExecutables,
) => {
  const match = /^execve\("([^"]+)", (\[[^\]]*\])/u.exec(line);
  if (match === null || !executables.has(match[1])) return false;
  const argv = [match[1], ...PROCESS_INVENTORY_PS_ARGUMENTS];
  return (
    match[2] === `[${argv.map((value) => JSON.stringify(value)).join(", ")}]`
  );
};
