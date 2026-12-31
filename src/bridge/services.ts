import { ApiError } from "@cadence/screen-ui";
import { channel } from "./channel";
import type { DisplayScope } from "./scope";

type Bag = Record<string, unknown>;

/** Hosted screen service call args byte ceiling (`screen-services.ts`). */
export const SCREEN_SERVICE_ARGS_BYTES = 16 * 1024;
/**
 * Hosted record/review write args byte ceiling.
 * Matches currently deployed Cadence host's `recordArgsLimit` (48 KiB) for zero
 * deploy-order risk; `agenticos-v2` already allows 128 KiB and this can be
 * bumped once Cadence's host bump ships.
 */
export const RECORD_SERVICE_ARGS_BYTES = 48 * 1024;

const RECORD_BUDGET_VERBS = new Set(["records.create", "records.update", "minutes.review"]);

export function argBytesLimitForVerb(verb: string): number {
  return RECORD_BUDGET_VERBS.has(verb) ? RECORD_SERVICE_ARGS_BYTES : SCREEN_SERVICE_ARGS_BYTES;
}

export interface CallArgs {
  "records.list": { query?: string; limit?: number; cursor?: string };
  "records.show": { record_id: string };
  "records.create": { record_id: string; profile: unknown; consent_provenance?: unknown };
  "records.update": {
    record_id: string;
    expected_revision: number;
    profile: unknown;
    consent_provenance?: unknown;
  };
  "minutes.review":
    | { op: "info"; record_id: string }
    | { op: "draft" | "draft_status"; record_id: string; expected_revision: number; request_id: string; locale: "en" | "zh-HK" }
    | { op: "submit"; record_id: string; expected_revision: number; request_id: string; draft: unknown }
    | { op: "decision"; record_id: string; proposal_id: string; decision: "approve" | "decline" };
  "screen.text-assist.v2":
    | { op: "available" }
    | { op: "request"; request_id: string; draft: string; context: { kind: "minutes_record"; record_id: string; revision: number } }
    | { op: "cancel"; request_id: string };
  "screen.route.patch": {
    section?: "all" | "new" | "followups";
    view?: "list" | "new";
    record_id?: string | null;
    segment_id?: string | null;
    replace?: boolean;
  };
}

// Closed field allowlist checked at runtime before serialization and parsed statically by screen_inputs.mjs.
export const CALL_FIELDS: Record<Exclude<keyof CallArgs, "screen.text-assist.v2">, readonly string[]> = {
  "records.list": ["query", "limit", "cursor"],
  "records.show": ["record_id"],
  "records.create": ["record_id", "profile", "consent_provenance"],
  "records.update": ["record_id", "expected_revision", "profile", "consent_provenance"],
  "minutes.review": ["op", "record_id", "expected_revision", "request_id", "locale", "draft", "proposal_id", "decision"],
  "screen.route.patch": ["section", "view", "record_id", "segment_id", "replace"],
};
export const OPERATIONS = [...Object.keys(CALL_FIELDS)];

export function measureArgsBytes(args: Bag): number {
  const cleaned = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
  return new TextEncoder().encode(JSON.stringify(cleaned)).length;
}

export function cleanArgs(verb: string, args: Bag): Bag {
  const fields = CALL_FIELDS[verb as keyof typeof CALL_FIELDS] as readonly string[] | undefined;
  if (!fields || !args || typeof args !== "object" || Array.isArray(args)) {
    throw new ApiError("Unlisted Meeting minutes operation", 400);
  }
  for (const key of Object.keys(args)) {
    if (!fields.includes(key)) {
      throw new ApiError(`Refused Meeting minutes field: ${key}`, 400);
    }
  }
  const value = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
  const limit = argBytesLimitForVerb(verb);
  if (new TextEncoder().encode(JSON.stringify(value)).length > limit) {
    const label = limit === RECORD_SERVICE_ARGS_BYTES ? "48 KiB" : "16 KiB";
    throw new ApiError(`Meeting minutes request exceeds its ${label} wire budget`, 413);
  }
  return value;
}

export const onWrite = (f: () => void) => channel.onWrite(f);

export async function serviceCall<T = unknown, K extends keyof CallArgs = keyof CallArgs>(
  scope: DisplayScope,
  verb: K,
  args: CallArgs[K],
): Promise<T> {
  return channel.call<T, K>(scope, verb, args);
}
