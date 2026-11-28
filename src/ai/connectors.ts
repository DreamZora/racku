/**
 * The connectors through which devices pass the forms of `racku/ai`.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#the-chat-connector
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-connector
 */
import { connector, rpc, stream } from "../connector.ts";
import { ChatRequestSchema, ChatResponseSchema } from "./chat/form.ts";
import { DecisionRequestSchema, DecisionResponseSchema } from "./decision/form.ts";
import { GenerationRequestSchema, GenerationTaskSchema } from "./generation/form.ts";

/**
 * `ai-chat/v1`: a chat model behind a device. `complete` answers with the whole response;
 * `stream` answers with a byte stream of `chat.event` envelopes of the container, which the
 * provider writes with `packStream("chat.event")` and the caller reads with
 * `unpackStream("chat.event")`. The member decides whether the answer streams, whatever the
 * request's `stream` says. A provider whose vendor answers with an error throws `aiError(error)`;
 * once `stream` has answered, such an error is the stream's last event.
 */
export const AiChat = connector("ai-chat/v1", {
  complete: rpc(ChatRequestSchema, ChatResponseSchema),
  stream: rpc(ChatRequestSchema, stream()),
});

/**
 * `ai-generation/v1`: image and video generation behind a device. `start` answers with the task
 * as the vendor reports it: `succeeded` or `failed` for an API that answers at once, and `queued`
 * or `running` with the id to poll otherwise. `get` answers with a task's state now, from its
 * `id`, `model`, and `extensions`. `cancel` cancels a task that hasn't ended, and fails with
 * `AI_UNMAPPED` where the vendor can't. Vendor errors, a `429` on a poll included, are
 * `aiError(error)`.
 */
export const AiGeneration = connector("ai-generation/v1", {
  start: rpc(GenerationRequestSchema, GenerationTaskSchema),
  get: rpc(GenerationTaskSchema, GenerationTaskSchema),
  cancel: rpc(GenerationTaskSchema, GenerationTaskSchema),
});

/**
 * `ai-decision/v1`: a decision model behind a device. `decide` answers a request with the
 * response, its answers in the order of the questions. A provider whose vendor answers with an
 * error throws `aiError(error)`, a `RackError` with the code `AI_VENDOR`. A call that its caller
 * cancels, or whose timeout passes, aborts `call.signal` at the provider, which passes it on to
 * its request to the vendor. Decisions take about 100 ms, so the rack's default timeout fits.
 */
export const AiDecision = connector("ai-decision/v1", {
  decide: rpc(DecisionRequestSchema, DecisionResponseSchema),
});
