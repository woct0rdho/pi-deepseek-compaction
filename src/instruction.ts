// The compaction instruction and Pi's summary framing text.

import type { UserMessage } from "@earendil-works/pi-ai";

// Version of {@link COMPACTION_INSTRUCTION}, recorded in every compaction's
// details so a stored summary can be traced back to the prompt that produced it.
// Version 2 follows the simplified DSH checkpoint handoff prompt (deepseek-harness
// commits c845a21250 and 85bd14a72c), adapted to Pi's <summary> framing and
// appended file-list blocks.
export const INSTRUCTION_VERSION = 2;

// Pi's framing around a summary when it rebuilds the conversation. Not exported
// by the Pi package, so it is copied here for exact pricing of the replacement
// message. A wording change in Pi shifts the estimate by a few tokens.
export const COMPACTION_SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";

// Closing half of Pi's summary framing. See {@link COMPACTION_SUMMARY_PREFIX}.
export const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";

// Plugin name recorded on the instruction message.
export const INSTRUCTION_SOURCE = "@deepseek-ai/pi-deepseek-compaction";

export const COMPACTION_INSTRUCTION = [
  "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",
  "",
  "Include:",
  "- Current progress and key decisions made",
  "- Important context, constraints, or user preferences",
  "- What remains to be done (clear next steps)",
  "- Any critical data, examples, or references needed to continue",
  "",
  "Be concise, structured, and focused on helping the next LLM seamlessly continue the work.",
  "",
  "- Output only the checkpoint text: do not call any tool.",
  "- If the conversation contains an earlier <summary> block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.",
  "- Do not write <read-files>/<modified-files> lists. The harness appends them.",
  "",
].join("\n");

export function buildInstructionMessage(customInstructions?: string): UserMessage {
  const focus = customInstructions?.trim();
  const text = focus === undefined || focus.length === 0
    ? COMPACTION_INSTRUCTION
    : `${COMPACTION_INSTRUCTION}\n\nAdditional focus:\n${focus}`;
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  };
}

export function framedSummaryText(summary: string): string {
  return `${COMPACTION_SUMMARY_PREFIX}${summary}${COMPACTION_SUMMARY_SUFFIX}`;
}
