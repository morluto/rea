/** The capture host's identity, which captured state can hold and a shared bundle must not. */
export interface HostIdentity {
  readonly home: string;
  readonly hostname: string | null;
  readonly user: string | null;
}

export const SEED_HOME = "/home/user";
const SEED_HOST = "localhost";
const SEED_LOGIN = `user@${SEED_HOST}`;
/** What the scrub writes, which a search for what is left must not take for what it replaced. */
const REPLACEMENTS = [SEED_LOGIN, SEED_HOME, SEED_HOST];

const WORD = String.raw`\p{L}\p{N}_`;
const HOME_END = String.raw`(?![${WORD}.@+~-])`;
const HOST_END = String.raw`(?![${WORD}-]|\.[${WORD}])`;

const escaped = (text: string): string =>
  text.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");

const homeOf = ({ home }: HostIdentity): string | undefined =>
  home.length > 1 && home !== SEED_HOME ? home : undefined;

const loginOf = ({ hostname, user }: HostIdentity): string | undefined =>
  hostname === null || user === null || `${user}@${hostname}` === SEED_LOGIN
    ? undefined
    : `${user}@${hostname}`;

const hostOf = ({ hostname }: HostIdentity): string | undefined =>
  hostname === null || hostname === SEED_HOST ? undefined : hostname;

/** The spellings a bundle must not hold: the captured home, `user@host` and the host name. */
export const identitySpellings = (identity: HostIdentity): readonly string[] =>
  [homeOf(identity), loginOf(identity), hostOf(identity)].filter(
    (spelling): spelling is string => spelling !== undefined,
  );

const identityPatternCache = new WeakMap<HostIdentity, RegExp | null>();
const homePatternCache = new WeakMap<HostIdentity, RegExp | null>();

const identityPattern = (identity: HostIdentity): RegExp | undefined => {
  const cached = identityPatternCache.get(identity);
  if (cached !== undefined) {
    if (cached !== null) cached.lastIndex = 0;
    return cached ?? undefined;
  }
  const home = homeOf(identity);
  const login = loginOf(identity);
  const host = hostOf(identity);
  const alternatives = [
    ...(home === undefined ? [] : [`(?<home>${escaped(home)})${HOME_END}`]),
    ...(login === undefined
      ? []
      : [`(?<![${WORD}.+-])(?<login>${escaped(login)})${HOST_END}`]),
    ...(host === undefined
      ? []
      : [`(?<![${WORD}.-])(?<host>${escaped(host)})${HOST_END}`]),
  ];
  const compiled =
    alternatives.length === 0 ? null : new RegExp(alternatives.join("|"), "gu");
  identityPatternCache.set(identity, compiled);
  return compiled ?? undefined;
};

const homePattern = (identity: HostIdentity, home: string): RegExp => {
  const cached = homePatternCache.get(identity);
  if (cached !== undefined && cached !== null) return cached;
  const compiled = new RegExp(`${escaped(home)}${HOME_END}`, "u");
  homePatternCache.set(identity, compiled);
  return compiled;
};

export const scrubHostIdentity = (
  text: string,
  identity: HostIdentity,
): string => {
  const pattern = identityPattern(identity);
  return pattern === undefined
    ? text
    : text.replace(pattern, (...match: unknown[]) => {
        const groups = match.at(-1) as Record<string, string | undefined>;
        if (groups.home !== undefined) return SEED_HOME;
        return groups.login === undefined ? SEED_HOST : SEED_LOGIN;
      });
};

export const identityLeftIn = (
  text: string,
  identity: HostIdentity,
): string | undefined => {
  const home = homeOf(identity);
  return identitySpellings(identity).find((spelling) => {
    const rest = REPLACEMENTS.filter((own) => own.includes(spelling)).reduce(
      (remaining, own) => remaining.replaceAll(own, "\u0000"),
      text,
    );
    return spelling === home
      ? homePattern(identity, home).test(rest)
      : rest.includes(spelling);
  });
};
