// `--agents` on `sandbox create` and `browser launch`: whose logins the new machine gets.
// Server: services/sandbox-agents.ts. Left out = every agent connected in the project.

export const AGENTS_OPTION = "--agents <names>";
export const AGENTS_HELP = "Agents that get their logins here, comma-separated: claude, codex, grok, gemini, opencode, pi, prime (`lizard agents` lists what is connected). Default: every connected one; `none` = none";

/** "claude,codex" as the API's list; "none" is an empty one. */
export function parseAgents(value: string): string[] {
  const names = value.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  // An empty value is a shell variable that was not set: every login would go in without a word.
  if (!names.length) throw new Error("--agents takes agents, e.g. claude,codex, or `none`");
  if (names.includes("none")) {
    if (names.length > 1) throw new Error("--agents takes agents or `none`, not both");
    return [];
  }
  return [...new Set(names)];
}
