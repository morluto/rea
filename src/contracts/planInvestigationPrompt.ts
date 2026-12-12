import type { PromptContract } from "./promptContracts.js";

const required = (description: string) => ({
  description,
  required: true,
});

const optional = (description: string) => ({
  description,
  required: false,
});

/** Provider-aware plan-only workflow for the connected host agent. */
export const PLAN_INVESTIGATION_PROMPT = {
  name: "plan_investigation",
  title: "Plan an investigation",
  description:
    "Turn an analyst goal into a bounded, evidence-aware task plan using the tools and providers available in the connected REA server.",
  objective:
    "Produce a reviewable investigation plan with ordered tasks, dependencies, expected Evidence, authority boundaries, completion criteria, and unresolved questions. Planning does not execute the target or any analysis tool.",
  arguments: {
    goal: required("Question or outcome the investigation should answer"),
    target_path: optional(
      "Absolute path or URL for the intended target; omit when the target is not selected yet",
    ),
    success_criteria: optional(
      "Observable conditions that would make the investigation useful to the caller",
    ),
  },
  steps: [
    {
      tools: [],
      instruction:
        "Plan only; do not call analysis tools, launch or attach to a target, write files, or claim that specialists were spawned. Use the connected host agent's reasoning and the tools it actually advertises. Break the goal into ordered tasks with task IDs, dependencies, proposed specialist role, exact available tool names, expected Evidence and source locations, side effects or authority needed, and a completion criterion. Separate missing inputs and competing explanations as questions or unknowns. Do not invent provider support. Treat any caller-stated authorization basis as an unverified declaration, not proof or a permission grant.",
    },
    {
      tools: ["analyze_javascript_application", "trace_application_feature"],
      availability: "optional",
      instruction:
        "For JavaScript/Electron targets, plan static application analysis first, then feature tracing from a concrete question seed. Cite module and line Evidence; do not execute target code.",
    },
    {
      tools: ["inspect_web_page"],
      availability: "optional",
      instruction:
        "For web targets, plan static page inspection and endpoint follow-up. Mark runtime-rendered behavior and authenticated flows unknown unless separate browser evidence is available.",
    },
    {
      tools: ["capture_browser_scenario"],
      availability: "optional",
      instruction:
        "If browser runtime evidence is essential, propose a bounded capture scenario and its stop conditions as a separate, explicitly authorized task. Do not capture during planning.",
    },
    {
      tools: ["inspect_android_package"],
      availability: "optional",
      instruction:
        "For Android targets, check whether the required JADX provider is configured before proposing package, manifest, class, or resource analysis; do not claim unavailable decompilation.",
    },
    {
      tools: ["inspect_managed_artifact"],
      availability: "optional",
      instruction:
        "For managed targets, plan assembly and metadata inspection through the configured provider, then focused method analysis only if advertised.",
    },
    {
      tools: ["open_binary", "search_strings", "analyze_function"],
      availability: "optional",
      instruction:
        "For native targets, establish the active target and configured provider capabilities before planning strings, symbols, functions, or call relationships. Keep missing engines and symbols explicit.",
    },
    {
      tools: ["capture_process_scenario"],
      availability: "optional",
      instruction:
        "When runtime execution is necessary, plan a dry-run scenario with bounded inputs, timeout, observations, and cleanup. Execution requires separate caller authorization; a basis declaration alone is not permission.",
    },
  ],
} satisfies PromptContract;
