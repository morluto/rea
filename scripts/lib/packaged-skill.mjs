export async function verifySkillToolCount(recordedCount) {
  const { TOOL_CONTRACTS } =
    await import("../../dist/contracts/toolContracts.js");
  if (recordedCount !== TOOL_CONTRACTS.length)
    throw new Error(
      "packaged skill metadata did not match the catalog shipped in the package: recorded and live tool counts differ",
    );
  return TOOL_CONTRACTS.length;
}

export function pinPackagedSkill(content, latest, pinned) {
  const update = "`npx " + latest + " setup`";
  return content
    .split(update)
    .map((part) => part.replaceAll(latest, pinned))
    .join(update);
}

export function assertPackagedSkillRecoveryPinned(content, latest, pinned) {
  if (
    pinPackagedSkill(content, latest, pinned) !== content ||
    !content.includes(pinned)
  )
    throw new Error(
      "Packaged plugin skill recovery is not pinned to the shipped runtime",
    );
}
