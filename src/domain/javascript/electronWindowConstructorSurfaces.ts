import type { ElectronWindowConstructor } from "./electronStaticAnalysisTypes.js";

export interface ElectronWindowConstructorSurface {
  readonly preferences: boolean;
  readonly webContents: boolean;
  readonly selfLoad: boolean;
}

export const ELECTRON_WINDOW_CONSTRUCTOR_SURFACES: Readonly<
  Record<ElectronWindowConstructor, ElectronWindowConstructorSurface>
> = {
  BrowserWindow: { preferences: true, webContents: true, selfLoad: true },
  BaseWindow: { preferences: false, webContents: false, selfLoad: false },
  BrowserView: { preferences: true, webContents: true, selfLoad: false },
  WebContentsView: { preferences: true, webContents: true, selfLoad: false },
};

const CONSTRUCTOR_NAMES: ReadonlySet<string> = new Set(
  Object.keys(ELECTRON_WINDOW_CONSTRUCTOR_SURFACES),
);

export const electronWindowConstructor = (
  name: string,
): ElectronWindowConstructor | undefined =>
  CONSTRUCTOR_NAMES.has(name) ? (name as ElectronWindowConstructor) : undefined;
