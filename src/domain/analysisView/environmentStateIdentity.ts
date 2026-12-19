import { compositeKey } from "../unicodeCodePointOrder.js";

export const environmentEntityKey = (
  type: string,
  collection: string,
  id: string,
): string => compositeKey([type, collection, id]);

export const environmentCollectionKey = (
  type: string,
  collection: string,
): string => compositeKey([type, collection]);
