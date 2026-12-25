import { kunaProjectDeadline } from "../../../../src/kuna/KunaConfiguration.js";
import type { KunaProjectRequest } from "../../../../src/kuna/KunaProjectCache.js";

export const withKunaProjectDeadline = (
  request: Omit<KunaProjectRequest, "deadline">,
): KunaProjectRequest => ({
  ...request,
  deadline: kunaProjectDeadline(request.installation.configuration),
});
