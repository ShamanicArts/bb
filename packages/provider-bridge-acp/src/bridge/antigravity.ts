import { USER_QUESTION_MAX_OPTIONS } from "@bb/domain";
import type { UserQuestionPendingInteractionPayload } from "@bb/domain";
import { isRecord } from "@bb/provider-bridge-protocol/bridge-kit";
import {
  acpToolCallUpdateEventSchema,
  type AcpPermissionOption,
  type AcpSessionUpdate,
} from "../wire.js";

export function antigravityVersionAtLeast(
  version: string | null | undefined,
  minimumPatch: number,
): boolean {
  const semver = /^(\d+)\.(\d+)\.(\d+)(?:$|[+-])/u.exec(version ?? "");
  if (!semver) return false;
  const [major, minor, patch] = semver.slice(1).map(Number);
  return (
    major > 1 ||
    (major === 1 && (minor > 5 || (minor === 5 && patch >= minimumPatch)))
  );
}

export function antigravitySessionMetadata(
  capabilities: unknown,
  instructions: string | undefined,
):
  | { _meta: { antigravity: { systemPrompt: { append: string } } } }
  | undefined {
  if (!instructions || !isRecord(capabilities)) return undefined;
  const meta = capabilities["_meta"];
  const antigravity = isRecord(meta) ? meta["antigravity"] : undefined;
  const prompt = isRecord(antigravity)
    ? antigravity["systemPrompt"]
    : undefined;
  if (!isRecord(prompt) || prompt["append"] !== true) return undefined;
  return { _meta: { antigravity: { systemPrompt: { append: instructions } } } };
}

const ANTIGRAVITY_TOOL_TITLES = new Set(["Run schedule", "Running schedule"]);

export const antigravityBackgroundInstructions = [
  "When a finite command such as a build or test returns a running background task ID, Antigravity wakes you when it exits. Say what is still running, then check the result and continue when you wake. Use that completion event instead of polling or starting a monitor.",
  "For a dev server or watcher, run a separate readiness check with a timeout before any step that needs it. Continue after the check succeeds, or report its failure.",
].join("\n\n");

export interface AntigravityWork {
  commands: Map<string, "pending" | "running" | "daemon">;
  awaitingReply: boolean;
  settleTimer: ReturnType<typeof setTimeout> | undefined;
  onPromptSettled: (() => void) | undefined;
}

export function createAntigravityWork(): AntigravityWork {
  return {
    commands: new Map(),
    awaitingReply: false,
    settleTimer: undefined,
    onPromptSettled: undefined,
  };
}

export function noteAntigravityWork(
  work: AntigravityWork,
  update: AcpSessionUpdate,
): boolean {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "plan":
      return true;
    case "tool_call":
    case "tool_call_update": {
      const parsed = acpToolCallUpdateEventSchema.safeParse(update);
      if (!parsed.success) return false;
      const { toolCallId, status, kind, title, rawInput } = parsed.data;
      const previous = work.commands.get(toolCallId);
      const isDaemon = isRecord(rawInput) ? rawInput["IsDaemon"] : undefined;
      if (
        status === "completed" ||
        status === "failed" ||
        status === "cancelled"
      ) {
        work.commands.delete(toolCallId);
      } else if (
        isDaemon === true ||
        (previous === "daemon" && isDaemon !== false)
      ) {
        work.commands.set(toolCallId, "daemon");
      } else if (
        previous !== undefined ||
        kind === "execute" ||
        ANTIGRAVITY_TOOL_TITLES.has(title ?? "")
      ) {
        work.commands.set(
          toolCallId,
          status === "in_progress" ||
            (status === undefined && previous === "running")
            ? "running"
            : "pending",
        );
      }
      return true;
    }
    default:
      return false;
  }
}

export function hasRunningAntigravityCommands(work: AntigravityWork): boolean {
  for (const status of work.commands.values()) {
    if (status === "running") return true;
  }
  return false;
}

export function antigravityQuestionPayload(
  id: string,
  title: string | undefined,
  options: readonly AcpPermissionOption[],
): UserQuestionPendingInteractionPayload | undefined {
  const optionIds = new Set(options.map((option) => option.optionId));
  if (
    !options.length ||
    options.length > USER_QUESTION_MAX_OPTIONS ||
    optionIds.size !== options.length ||
    options.some((option) => !option.optionId.trim())
  ) {
    return undefined;
  }
  return {
    kind: "user_question",
    questions: [
      {
        id,
        prompt: title?.trim().slice(0, 8_000) || "Choose an option.",
        multiSelect: false,
        allowFreeText: false,
        required: true,
        options: options.map((option) => ({
          value: option.optionId,
          label: option.name.trim().slice(0, 512) || option.optionId,
        })),
      },
    ],
  };
}
