export const urlDeclaresQueryOrFragment = (url: URL): boolean =>
  url.href.includes("?") || url.href.includes("#");
