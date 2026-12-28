import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AiVendor, type ChatClient, chatClient } from "racku/ai";
import * as v from "valibot";

/** The most that the model's API may send nothing: for the head of its answer, and between pieces. */
export const IDLE_TIMEOUT = 10_000;

const Model = v.object({
  api: v.picklist(["anthropic", "openai"]),
  url: v.pipe(v.string(), v.url()),
  key: v.pipe(v.string(), v.minLength(1)),
  model: v.pipe(v.string(), v.minLength(1)),
});

/** A client of the model that `model.json` names now. Its errors never repeat the file's content. */
export function modelClient(port: Parameters<typeof chatClient>[0], baseDir: string): ChatClient {
  let setting: v.InferOutput<typeof Model>;
  try {
    setting = v.parse(Model, JSON.parse(readFileSync(join(baseDir, "model.json"), "utf8")));
  } catch {
    throw new Error("model.json can't be read, or isn't a model's setting");
  }
  const vendor: AiVendor = {
    api: setting.api === "anthropic" ? "anthropic.messages" : "openai.chat",
    url: setting.url,
    key: setting.key,
    model: setting.model,
  };
  return chatClient(port, vendor, { timeout: IDLE_TIMEOUT });
}
