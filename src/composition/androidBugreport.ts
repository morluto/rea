import type { AndroidBugreportPort } from "../ports/android/AndroidBugreportPort.js";
import { AndroidBugreportService } from "../application/android/AndroidBugreportService.js";
import { AndroidBugreportProvider } from "../android/AndroidBugreportProvider.js";

/** Compose read-only bugreport inspection without a device, execution, or network. */
export const createAndroidBugreportService = (): AndroidBugreportService => {
  const provider: AndroidBugreportPort = new AndroidBugreportProvider();
  return new AndroidBugreportService(provider);
};
