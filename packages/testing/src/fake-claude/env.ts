/** The environment variables the fake claude companion reads. */
export const FAKE_CLAUDE_ENV = {
  /** Path of a script (../script.ts) to run before the built-in behaviour. */
  script: "FAKE_CLAUDE_SCRIPT",
  /** Path to write `{argv, env}` to at startup. */
  record: "FAKE_CLAUDE_RECORD",
} as const;

/** The CLI session id the fake reports, unless it was resumed (then it is the resumed one). */
export const FAKE_CLAUDE_SESSION = "fake-claude-session";

/**
 * The frames a claude companion writes (ADR 0032). The fake is how a hub test drives them, and the
 * real companion is held to the same list: a frame type outside it is either a typo or a change that
 * has to reach this file, the fake and the translator in one pull request.
 */
export const CLAUDE_FRAME_TYPES = [
  // The SDK's own records, forwarded as they arrive.
  "system",
  "stream_event",
  "assistant",
  "user",
  "result",
  "rate_limit_event",
  // The companion's own frames.
  "turn_start",
  "agent_settled",
  "permission_request",
  "permission_settled",
  "response",
  "skill",
  "host_error",
  "host_exit",
] as const;

export type ClaudeFrameType = (typeof CLAUDE_FRAME_TYPES)[number];

/**
 * The frames a hub sends the companion, which it must be able to read. A `permission_response` may
 * carry `updatedInput`, the SDK's own shape for a tool that runs with the operator's answer merged
 * in — how an `AskUserQuestion` is answered (ADR 0032).
 */
export const CLAUDE_INPUT_TYPES = ["prompt", "permission_response", "request"] as const;
