function stringEnd(source, start, language) {
  const quote = source[start];
  if (language === "assembly" && quote === "'") {
    const end = start + (source[start + 1] === "\\" ? 3 : 2);
    return source[end] === "'" ? end + 1 : end;
  }
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === quote || source[i] === "\n") return i + 1;
  }
  return source.length;
}

function watBlockEnd(source, start) {
  const delimiters = /\(;|;\)/gu;
  delimiters.lastIndex = start + 2;
  let depth = 1;
  for (let match; (match = delimiters.exec(source));) {
    depth += match[0] === "(;" ? 1 : -1;
    if (!depth) return delimiters.lastIndex;
  }
  return source.length;
}

function assemblyLineComment(source, start, ca65) {
  const before = source
    .slice(source.lastIndexOf("\n", start - 1) + 1, start)
    .trim();
  if (!before) return true;
  if (source[start] === ";") return ca65;
  if (ca65 || before.endsWith(",")) return false;
  const operand = source.slice(start + 1);
  return /^[ \t]/u.test(operand) && !/^[ \t]*[+\-~(]?\d/u.test(operand);
}

export function* fixtureComments(language, source) {
  const markers =
    language === "wat"
      ? /"|;;|\(;/gu
      : language === "assembly"
        ? /["'#;]|\/[/*]/gu
        : /["'`#]/gu;
  const ca65 = language === "assembly" && /^\s*\.setcpu\b/imu.test(source);
  for (let match; (match = markers.exec(source));) {
    const { index: start } = match;
    const marker = match[0];
    if (marker === '"' || marker === "'" || marker === "`") {
      markers.lastIndex = stringEnd(source, start, language);
      continue;
    }
    if (
      language === "assembly" &&
      (marker === ";" || marker === "#") &&
      !assemblyLineComment(source, start, ca65)
    )
      continue;
    let end;
    if (marker === "(;") end = watBlockEnd(source, start);
    else if (marker === "/*") {
      const close = source.indexOf("*/", start + 2);
      end = close < 0 ? source.length : close + 2;
    } else {
      const newline = source.indexOf("\n", start);
      end = newline < 0 ? source.length : newline;
    }
    yield { start, end };
    markers.lastIndex = end;
  }
}
