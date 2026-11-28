import { device } from "racku";
import {
  AiDecision,
  aiError,
  type DecisionAnswer,
  fromResponse,
  readDecisionResponse,
  readError,
  toRequest,
  type VendorItem,
  writeDecisionRequest,
} from "racku/ai";
import * as v from "valibot";

const API = "typesafe.systemone";

/**
 * A provider of `ai-decision/v1` that calls a vendor speaking TypeSafe's System One API at the
 * configured URL: the tests run a fake one. System One answers in a map, so the provider puts the
 * answers in the order of the questions, by the names that its request gave them.
 */
export default device({
  model: "ai-decider",
  config: v.object({ url: v.string() }),
  provides: { decisions: AiDecision },
  powerOn: (ctx) => ({
    decisions: {
      decide: async (request, call) => {
        const http = writeDecisionRequest(API, request);
        const response = await fetch(
          toRequest(ctx.config.url, http, {
            headers: { authorization: "Bearer test-key" },
            signal: call.signal,
          }),
        );
        const answer = await fromResponse(response);
        if (answer.status >= 400) throw aiError(readError(API, answer.body, answer.status));
        const decision = readDecisionResponse(API, answer.body);
        const names = request.questions.map((question, index) =>
          question.type !== "vendor" && question.name !== undefined
            ? question.name
            : `q${index + 1}`,
        );
        const byName = new Map<string, DecisionAnswer | VendorItem>();
        for (const item of decision.answers) {
          if (item.type !== "vendor" && item.name !== undefined) byName.set(item.name, item);
        }
        const ordered = names.flatMap((name) => byName.get(name) ?? []);
        const others = decision.answers.filter((item) => !ordered.includes(item));
        return { ...decision, answers: [...ordered, ...others] };
      },
    },
  }),
});
