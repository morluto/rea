const FIRST_RELEASE_IGNORING_EMPTY_VALUES = 27;

export const expectsRootSearch = (setting, emptyEntrySearch, macosMajor) =>
  emptyEntrySearch &&
  (macosMajor < FIRST_RELEASE_IGNORING_EMPTY_VALUES || !setting.endsWith("="));
