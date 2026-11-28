/**
 * `ai-agent/v1`, the connector through which a device runs agents for the others, and the
 * schemas of its calls.
 *
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#the-connector
 */
import * as v from "valibot";
import { connector, event, rpc } from "../../connector.ts";
import { ChatPartSchema, ChatResponseSchema, ChatUsageSchema } from "../chat/form.ts";
import { isRecord, JsonSchema } from "../common.ts";
import {
  AgentInputSchema,
  type AgentPendingCall,
  type AgentResult,
  AgentStateSchema,
  type AgentStatus,
} from "./form.ts";

const STATUSES = ["running", "paused", "done", "failed", "cancelled"] as const;

const PendingSchema = v.object({
  id: v.string(),
  name: v.string(),
  input: v.string(),
  status: v.picklist(["waiting", "approval", "running", "done"]),
  approved: v.optional(v.boolean()),
  runInput: v.optional(v.string()),
  reason: v.optional(v.string()),
  result: v.optional(
    v.object({ content: v.array(ChatPartSchema), error: v.optional(v.boolean()) }),
  ),
});

/** What the host tells about a run. */
export interface AgentInfo {
  id: string;
  status: AgentStatus;
  steps: number;
  /** The calls that wait for an approval. */
  pending?: AgentPendingCall[];
  /** Why it paused. */
  reason?: string;
}

/** The schema of an {@link AgentInfo}. */
export const AgentInfoSchema = v.object({
  id: v.string(),
  status: v.picklist(STATUSES),
  steps: v.number(),
  pending: v.optional(v.array(PendingSchema)),
  reason: v.optional(v.string()),
}) as unknown as v.GenericSchema<AgentInfo>;

const ApprovalSchema = v.union([
  v.literal("allow"),
  v.object({ deny: v.string() }),
  v.object({ input: JsonSchema }),
  v.object({ result: v.union([v.string(), v.array(ChatPartSchema)]) }),
]);

const ErrorSchema = v.object({
  code: v.string(),
  message: v.string(),
  data: v.optional(JsonSchema),
});

/** The schema of an {@link AgentResult}. */
export const AgentResultSchema = v.object({
  status: v.picklist(STATUSES),
  state: AgentStateSchema,
  response: v.optional(ChatResponseSchema),
  text: v.optional(v.string()),
  stopReason: v.optional(v.string()),
  error: v.optional(ErrorSchema),
  pending: v.optional(v.array(PendingSchema)),
  usage: ChatUsageSchema,
}) as unknown as v.GenericSchema<AgentResult>;

/** The schema of an event of `ai-agent/v1`: a run's id, the event's number in it, and the event. */
export const AgentRunEventSchema = v.object({
  id: v.string(),
  seq: v.number(),
  event: v.custom<Record<string, unknown>>(
    (value) => isRecord(value) && typeof value.type === "string",
    "Expected an event of an agent's run",
  ),
});

/**
 * `ai-agent/v1`: the runs of an agent behind a device. `start` begins a run and `resume` goes on
 * with one, `pause` and `cancel` stop one, `get` gives a run's state, `wait` answers when a run
 * stops, within the call's timeout, and `list` tells about the runs that the host holds. `event`
 * carries each run's events. The host's own failures are `AI_AGENT` with `data.reason`.
 */
export const AiAgent = connector("ai-agent/v1", {
  start: rpc(v.object({ input: AgentInputSchema, id: v.optional(v.string()) }), AgentInfoSchema),
  resume: rpc(
    v.object({
      id: v.string(),
      answers: v.optional(v.record(v.string(), ApprovalSchema)),
      input: v.optional(AgentInputSchema),
    }),
    AgentInfoSchema,
  ),
  pause: rpc(v.object({ id: v.string(), reason: v.optional(v.string()) }), AgentInfoSchema),
  cancel: rpc(v.object({ id: v.string() }), AgentInfoSchema),
  get: rpc(v.object({ id: v.string() }), AgentStateSchema),
  wait: rpc(v.object({ id: v.string() }), AgentResultSchema),
  list: rpc(v.undefined(), v.array(AgentInfoSchema)),
  event: event(AgentRunEventSchema),
});
