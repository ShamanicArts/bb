import type { CodexAiFailureCode } from "./host-contract.js";

export function transportFailureCode(
  error: unknown,
  depth = 0,
): string | null {
  if (depth > 3 || error === null || typeof error !== "object") return null;
  if (
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
  ) {
    return error.code;
  }
  if ("cause" in error) {
    const code = transportFailureCode(error.cause, depth + 1);
    if (code !== null) return code;
  }
  if (error instanceof AggregateError) {
    for (const child of error.errors) {
      const code = transportFailureCode(child, depth + 1);
      if (code !== null) return code;
    }
  }
  return null;
}

export class AiServiceFailure extends Error {
  readonly code: CodexAiFailureCode;
  readonly detailCode: string;

  constructor(code: CodexAiFailureCode, detailCode: string, message: string) {
    super(message);
    this.name = "AiServiceFailure";
    this.code = code;
    this.detailCode = detailCode;
  }
}

export function toAiServiceFailure(error: unknown): {
  ok: false;
  code: CodexAiFailureCode;
  message: string;
} {
  if (error instanceof AiServiceFailure) {
    console.error(`codex ai service: ${error.detailCode}: ${error.message}`);
    return { ok: false, code: error.code, message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === "AbortError") {
    return { ok: false, code: "timeout", message };
  }
  const transportCode = transportFailureCode(error);
  return {
    ok: false,
    code: "request_failed",
    message: transportCode === null ? message : `${message} (${transportCode})`,
  };
}
