const KIND_KEY = /^(?:[^:]*:)?(?:type|kind|shape)$/iu;

export const xmlCountKind = (attributes: Readonly<Record<string, unknown>>) => {
  const key = Object.keys(attributes).find((name) => KIND_KEY.test(name));
  const value = key === undefined ? undefined : attributes[key];
  return key !== undefined && typeof value === "string" && !value.includes("][")
    ? { key, value }
    : undefined;
};

export const isIdentifyingAttribute = (key: string): boolean =>
  /^(?:name|id|xid|.+:id)$/iu.test(key);

export const VIEW_STATE =
  /cursor|^select$|selection|selected|current[-_]?(?:layer|frame|view|colou?r|page|tab|tool|index|item|row|column|cell|sheet|slide|object|scene|track)|scroll|zoom|viewport|window|splitter|toplevel|topleft|uidata|namedview|view-?settings|(?:list|tree)-?view|config(?:uration)?-?settings|printer|history|edit(?:ing)?-?(?:time|duration|cycles?)|last-?saved|generator|document-?statistic|preview|thumbnail/iu;

export const isViewStateName = (name: string): boolean => VIEW_STATE.test(name);

const localName = (key: string) => (key.split(":").at(-1) ?? key).toLowerCase();

const NAME_LIKE = /(?:name|title|label|caption)$/u;
const STYLE_NAME = /(?:style|font|family|class|type)-?name$/u;
const HEX_TOKEN = /^[0-9a-f-]{8,}$/iu;
const LONG_TOKEN = /^(?=.*\d)[A-Za-z0-9+/=_-]{16,}$/u;

export const isPlaceholder = (value: string): boolean =>
  /^\(?(?:null|nil|none|undefined)\)?$/iu.test(value.trim());

const isRandomCaseId = (value: string): boolean =>
  /^u(?=[^]*[A-Z])(?=[^]*[a-z])[A-Za-z\d]{12}$/u.test(value) &&
  (/\d/u.test(value) ||
    (value.match(/\p{Ll}(?=\p{Lu})|\p{Lu}(?=\p{Ll})/gu)?.length ?? 0) >= 4);

export const isGuid = (value: string): boolean =>
  /^\{?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}?$/iu.test(value);

export const isGeneratedToken = (value: string): boolean =>
  HEX_TOKEN.test(value) ||
  isGuid(value) ||
  LONG_TOKEN.test(value) ||
  isRandomCaseId(value);

export const isGeneratedId = (value: string): boolean =>
  /^[A-Za-z]*[_-]?\d{6,}$/u.test(value) || isGeneratedToken(value);

export const isSaveNumberedId = (key: string, value: string): boolean =>
  /^(?:xml|draw):id$/iu.test(key) && /^id\d+$/u.test(value);

export const isNameLikeKey = (key: string): boolean => {
  const local = localName(key);
  return NAME_LIKE.test(local) && !STYLE_NAME.test(local);
};

const MEASURE = /^-?\d+(?:\.\d+)?(?:cm|mm|in|pt|pc|px|em|%)$/u;

export const isAutomaticStyle = (key: string, value: string): boolean =>
  /style-name$/iu.test(key) && /^[A-Za-z]{1,4}\d+$/u.test(value);

export const attributeTier = (key: string, value: string): 0 | 1 | 2 | 3 => {
  if (
    isViewStateName(key) ||
    isAutomaticStyle(key, value) ||
    MEASURE.test(value)
  )
    return 3;
  if (isNameLikeKey(key)) return 0;
  if (/\p{L}/u.test(value) && !isGeneratedToken(value)) return 1;
  return /^-?\d{1,5}$/u.test(value) ? 2 : 3;
};

export const rankAttributes = <Entry extends { key: string; value: string }>(
  entries: readonly Entry[],
): (Entry & { readonly tier: 0 | 1 | 2 | 3 })[] =>
  entries
    .map((entry) => ({ ...entry, tier: attributeTier(entry.key, entry.value) }))
    .toSorted((left, right) => left.tier - right.tier);
