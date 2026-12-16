export const macDeveloperIdRequirement = (
  identifier: string,
  teamIdentifier: string,
): string =>
  `= identifier "${identifier}" and anchor apple generic` +
  ` and certificate leaf[subject.OU] = "${teamIdentifier}"`;
