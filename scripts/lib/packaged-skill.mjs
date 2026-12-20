export function pinPackagedSkill(content, latest, pinned) {
  const update = "`npx " + latest + " setup`";
  return content
    .split(update)
    .map((part) => part.replaceAll(latest, pinned))
    .join(update);
}
