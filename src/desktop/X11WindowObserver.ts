import { ArtifactReaderFailure } from "../resources/index.js";
import {
  X11_WINDOW_PROPERTY_ARGUMENTS,
  parseX11ClientList,
  parseX11WindowProperties,
  type X11WindowProperties,
} from "../domain/desktop/x11Windows.js";
import {
  XpropUnavailableError,
  type DesktopWindowObserver,
  type ObservedWindow,
  type WindowSample,
} from "../ports/DesktopApplicationSession.js";
import {
  execFileOutput,
  execFileOutputFailure,
  ExecFileOutputCancelledError,
} from "../process/ExecFileOutput.js";

const XPROP_TIMEOUT_MS = 5_000;
const XPROP_MAX_BUFFER = 1024 * 1024;
const INCOMPLETE_READS = 4;

export class X11WindowObserver implements DesktopWindowObserver {
  readonly #command: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #known = new Map<
    string,
    { readonly properties: X11WindowProperties; readonly reads: number }
  >();

  constructor(command: string, environment: NodeJS.ProcessEnv) {
    this.#command = command;
    this.#environment = environment;
  }

  async #xprop(
    arguments_: readonly string[],
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    try {
      const { stdout } = await execFileOutput(this.#command, arguments_, {
        env: this.#environment,
        timeout: XPROP_TIMEOUT_MS,
        maxBuffer: XPROP_MAX_BUFFER,
        ...(signal === undefined ? {} : { signal }),
      });
      return stdout;
    } catch (cause: unknown) {
      if (cause instanceof ExecFileOutputCancelledError)
        throw new ArtifactReaderFailure(
          "cancelled",
          "X11 window query cancelled",
          {
            cause: cause.cause,
            cancellation: { reason: cause.cause },
          },
        );
      if (execFileOutputFailure(cause)?.code === "ENOENT")
        throw new XpropUnavailableError(this.#command);
      return undefined;
    }
  }

  async sample(
    refresh: (window: ObservedWindow) => boolean,
    signal?: AbortSignal,
  ): Promise<WindowSample> {
    const root = await this.#xprop(
      ["-root", "-notype", "_NET_CLIENT_LIST", "_NET_SUPPORTED"],
      signal,
    );
    if (root === undefined) return { state: "display_unreadable" };
    const ids = parseX11ClientList(root);
    if (ids === undefined) return { state: "no_client_list" };
    const windows: ObservedWindow[] = [];
    for (const id of this.#known.keys())
      if (!ids.includes(id)) this.#known.delete(id);
    for (const id of ids) {
      const cached = this.#known.get(id);
      const incomplete =
        cached !== undefined &&
        (cached.properties.class === null || cached.properties.pid === null) &&
        cached.reads < INCOMPLETE_READS;
      if (
        cached !== undefined &&
        !incomplete &&
        !refresh({ id, ...cached.properties })
      ) {
        windows.push({ id, ...cached.properties });
        continue;
      }
      const output = await this.#xprop(
        ["-id", id, ...X11_WINDOW_PROPERTY_ARGUMENTS],
        signal,
      );
      if (output === undefined) continue;
      const properties = parseX11WindowProperties(output);
      this.#known.set(id, { properties, reads: (cached?.reads ?? 0) + 1 });
      windows.push({ id, ...properties });
    }
    return { state: "listed", windows };
  }
}
