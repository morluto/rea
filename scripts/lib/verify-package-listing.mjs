export const parseTarListing = (stdout) => {
  const lineEnding = /(^|[^\r])\n/u.test(stdout) ? "\n" : "\r\n";
  return stdout.split(lineEnding).filter((member) => member.length > 0);
};
