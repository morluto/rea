import { AsyncLocalStorage } from "node:async_hooks";
import {
  selectedWebNetworkCaptureBudgets,
  type WebNetworkCaptureBudgets,
} from "../../domain/webNetworkCapture.js";

const accepted = new AsyncLocalStorage<Readonly<WebNetworkCaptureBudgets>>();
const defaults = Object.freeze(selectedWebNetworkCaptureBudgets({}));

export const withCaptureBudgets = <T>(
  budgets: WebNetworkCaptureBudgets,
  run: () => T,
): T => accepted.run(Object.freeze({ ...budgets }), run);

export const captureBudgets = (): Readonly<WebNetworkCaptureBudgets> =>
  accepted.getStore() ?? defaults;
