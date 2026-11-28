/**
 * Entry point of `racku/ai`: intermediate forms of AI APIs, their readers and writers for vendor
 * formats, server-sent events, the MessagePack container of the forms, and the connectors through
 * which devices pass them.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#what-rackuai-is
 */

export {
  type ChatApi,
  type ChatChoice,
  type ChatCitation,
  type ChatMessage,
  type ChatOutputFormat,
  type ChatPart,
  type ChatReasoning,
  type ChatRequest,
  ChatRequestSchema,
  type ChatResponse,
  ChatResponseSchema,
  type ChatStopReason,
  type ChatStreamEvent,
  ChatStreamEventSchema,
  type ChatTool,
  type ChatToolChoice,
  type ChatUsage,
  type ChatWriteOptions,
} from "./chat/form.ts";
export {
  type ChatCollector,
  type ChatStreamReader,
  type ChatStreamWriter,
  chatEvents,
  collectChat,
  convertChatRequest,
  convertChatResponse,
  convertChatStream,
  readChatRequest,
  readChatResponse,
  readChatStream,
  writeChatRequest,
  writeChatResponse,
  writeChatStream,
} from "./chat/index.ts";
export {
  type AiError,
  AiErrorSchema,
  type AiErrorType,
  aiError,
  dropExtensions,
  type Extensions,
  type Fallback,
  type FallbackAnswer,
  type Media,
  type Unmapped,
  type VendorItem,
  type WriteOptions,
} from "./common.ts";
export { AiChat, AiDecision, AiGeneration } from "./connectors.ts";
export { type AiKind, pack, packStream, unpack, unpackStream } from "./container.ts";
export {
  type DecisionAnswer,
  DecisionAnswerSchema,
  type DecisionApi,
  type DecisionBooleanAnswer,
  type DecisionBooleanQuestion,
  type DecisionBox,
  type DecisionBoxAnswer,
  type DecisionBoxQuestion,
  type DecisionChoiceAnswer,
  type DecisionChoiceProbability,
  type DecisionChoiceQuestion,
  type DecisionContent,
  DecisionContentSchema,
  type DecisionImagePart,
  type DecisionJsonPart,
  type DecisionLevel,
  DecisionLevelSchema,
  type DecisionMediaPart,
  type DecisionOption,
  DecisionOptionSchema,
  type DecisionPart,
  DecisionPartSchema,
  type DecisionQuestion,
  DecisionQuestionSchema,
  type DecisionRefusalAnswer,
  type DecisionRequest,
  DecisionRequestSchema,
  type DecisionResponse,
  DecisionResponseSchema,
  type DecisionScoreAnswer,
  type DecisionScoreProbability,
  type DecisionScoreQuestion,
  type DecisionTextPart,
  type DecisionUsage,
  DecisionUsageSchema,
  type DecisionWriteOptions,
} from "./decision/form.ts";
export {
  convertDecisionRequest,
  convertDecisionResponse,
  readDecisionRequest,
  readDecisionResponse,
  writeDecisionRequest,
  writeDecisionResponse,
} from "./decision/index.ts";
export { readError, writeError } from "./errors.ts";
export {
  type GenerationApi,
  type GenerationInput,
  type GenerationMediaOutput,
  type GenerationOutput,
  type GenerationRequest,
  GenerationRequestSchema,
  type GenerationRole,
  type GenerationStatus,
  type GenerationTask,
  GenerationTaskSchema,
  type GenerationTextOutput,
  type GenerationUsage,
  type GenerationWriteOptions,
} from "./generation/form.ts";
export {
  cancelGeneration,
  convertGenerationRequest,
  convertGenerationTask,
  pollGeneration,
  readGenerationRequest,
  readGenerationTask,
  writeGenerationRequest,
  writeGenerationTask,
} from "./generation/index.ts";
export {
  type AiHttpPart,
  type AiHttpRequest,
  type AiHttpResponse,
  fromRequest,
  fromResponse,
  type HttpReadOptions,
  toRequest,
  toResponse,
} from "./http.ts";
export type { CodecLimits } from "./msgpack.ts";
export {
  formatSse,
  readSse,
  type SseEvent,
  SseReader,
  type SseReadOptions,
  writeSse,
} from "./sse.ts";
