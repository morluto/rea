export const compareCountedBaseline = (counts, baseline, shrink) => {
  const grown = [];
  const stale = [];
  for (const [path, count] of counts) {
    const allowed = baseline[path] ?? 0;
    if (count > allowed) grown.push({ path, count, allowed });
  }
  for (const [path, allowed] of Object.entries(baseline)) {
    const count = counts.get(path) ?? 0;
    if (count < allowed) stale.push({ path, count, allowed });
  }
  if (!shrink || stale.length === 0)
    return { grown, stale, baseline, lowered: false };
  const shrunk = { ...baseline };
  for (const { path, count } of stale)
    if (count === 0) delete shrunk[path];
    else shrunk[path] = count;
  return { grown, stale: [], baseline: shrunk, lowered: true };
};

export const recordLoweredBaseline = (baselines, key, compared) => {
  if (!compared.lowered) return false;
  if (Object.keys(compared.baseline).length === 0) delete baselines[key];
  else baselines[key] = compared.baseline;
  return true;
};

const byCodeUnit = ([left], [right]) =>
  left < right ? -1 : left > right ? 1 : 0;

export const serializeCountedBaseline = (counts) =>
  `${JSON.stringify(
    Object.fromEntries(Object.entries(counts).sort(byCodeUnit)),
    null,
    2,
  )}\n`;

export const reconcileBaselineFile = (text, counts, shrink) => {
  if (counts === undefined || Object.keys(counts).length === 0) {
    if (text === undefined) return { action: "none" };
    return shrink ? { action: "delete" } : { action: "reject" };
  }
  const written = serializeCountedBaseline(counts);
  if (written === text) return { action: "none" };
  return shrink ? { action: "write", text: written } : { action: "reject" };
};
