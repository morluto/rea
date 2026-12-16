import { BeamService } from "../application/erlang/BeamService.js";
import { BeamProvider } from "../erlang/BeamProvider.js";

export const createBeamService = (): BeamService =>
  new BeamService(new BeamProvider());
