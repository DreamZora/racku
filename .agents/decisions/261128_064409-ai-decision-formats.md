# Decision: The decision form of racku/ai, and its converters for System One, OpenAI's Decisions API, OpenRouter, Perplexity, and Cloudflare's Clef

Status: accepted

## Background

- [racku/ai](261128_012949-ai-api-formats.md) fixes what the forms share. This decision fixes the form of decision services, which the user asked for: "research Jev, OpenAI, and other decision-service vendors, establish an intermediate format similarly, parse everything into it preserving differences in extension fields, convert to any vendor's format."
- A decision service answers questions about one piece of evidence with probabilities instead of text: yes or no, one of several choices, or a level on a scale. The research of 2026-11-28, which [Evidence](#evidence) records, found two families of wire formats:
  - **System One**, TypeSafe's API for its model Jev: `state` holds the evidence as a string or JSON; `questions` is a map from ids to questions of the types `noul`, `choice`, `score`, and, since Jev 1.14, `box`; choices and levels are `criteria`; answers come back in a map by the same ids, with `probabilities`, `confidence`, and a `legend` of the levels. OpenRouter's Decisions API, Perplexity's, Cloudflare's Clef, Inception's, Venice's, AI/ML API's, Kev, Ollama, and one of Vercel's endpoints follow it, each with departures: media parts in `state`, a top-level list of images, `refusal` answers, `locate` questions, other paths and error bodies.
  - **OpenAI's Decisions API**, for `gpt-6-luna`: `input` is a string or a list of messages; `questions` is a list with optional names, of the types `predicate`, `choice` with typed `choices`, and `score` with labeled `levels`; answers come back as a list in the order of the questions, with distributions as lists, and `refusal` answers. Vercel's `/v1/decisions` follows it.
- What doesn't carry over: `confidence` has at least four formulas among the vendors; only System One describes the two outcomes of a yes-or-no question; only OpenAI takes conversations and boolean choice values; only TypeSafe and the APIs that pass it through have `box`; only OpenAI and OpenRouter answer with `refusal`.
- Goals: extensibility, since apps route decisions between vendors through one form; reliability, since a question never reaches a vendor changed, and an answer never lands on another question, unless the caller's fallback makes it so; observability, since each vendor's confidence keeps the id of its API.

## Decision

### APIs and functions

| Id | API | Base URL | Request |
|---|---|---|---|
| `typesafe.systemone` | TypeSafe's System One API | `https://api.typesafe.ai/v1` | `POST /systemone` |
| `openai.decisions` | OpenAI's Decisions API | `https://api.openai.com/v1` | `POST /decisions` |
| `openrouter.decisions` | OpenRouter's Decisions API, in alpha | `https://openrouter.ai/api/alpha` | `POST /decisions` |
| `perplexity.decisions` | Perplexity's Decisions API | `https://api.perplexity.ai/v1` | `POST /decisions` |
| `cloudflare.clef` | Clef models on Cloudflare's Workers AI | `https://api.cloudflare.com/client/v4/accounts/{account}/ai` | `POST /run/@cf/cloudflare/{model}` |

- `readDecisionRequest(api, http)` and `writeDecisionRequest(api, request, options?)`: between the form's requests and the HTTP requests of [Generation formats](261128_063814-ai-generation-formats.md#http-requests-and-responses), since Clef puts the model in the path and TypeSafe wants headers.
  - TypeSafe: the reader reads a multipart request's `request` part as the body, and the file parts that its assets name by `part`; the writer writes JSON. The writer sends `typesafe-danger-zone-images: true` when the request holds an image or a box question. The reader keeps `typesafe-danger-zone-long-context` in the request's extensions as `headers`, which the writer writes back as headers, not into the body. Other headers aren't read.
  - Clef: `model` is the last segment of the path, such as `clef-flash`; a `model` of the body that differs stays in the extensions. The writer writes `model` in the path and in the body.
- `readDecisionResponse(api, body)` and `writeDecisionResponse(api, response, options?)`: between the form's responses and the bodies of the APIs' answers. Clef's body with `success: false` fails with `AI_INVALID`; `readError` reads it.
- `convertDecisionRequest(from, to, http, options?)` and `convertDecisionResponse(from, to, body, options?)`.
- Options of the writers: `fallback`; and, for responses, `questions`, the questions of the request that the response answers, as [Answers and questions](#answers-and-questions) uses them.
- `readError` and `writeError` cover the five APIs: System One's `{ detail }`, OpenAI's, OpenRouter's, and Perplexity's `{ error }`, and Cloudflare's `{ errors, success: false }`.

### The form

```ts
interface DecisionRequest {
  model?: string;
  input?: DecisionContent;            // the evidence that every question is about: System One's state, OpenAI's input
  questions: (DecisionQuestion | VendorItem)[];
  userId?: string;                    // an opaque id of the end user
  extensions?: Extensions;
}

type DecisionContent = string | (DecisionPart | VendorItem)[];
type DecisionPart =
  | { type: "text"; text: string; extensions?: Extensions }
  | { type: "json"; data: unknown; extensions?: Extensions }          // structured evidence
  | { type: "image"; source: Media; detail?: string; extensions?: Extensions }
  | { type: "audio" | "video" | "file"; source: Media; extensions?: Extensions };

type DecisionQuestion =
  | { type: "boolean"; name?: string; instructions?: DecisionContent;
      yes?: DecisionContent; no?: DecisionContent; extensions?: Extensions }   // what each outcome means
  | { type: "choice"; name?: string; instructions?: DecisionContent;
      options: { value: string | boolean; description?: DecisionContent; extensions?: Extensions }[];
      extensions?: Extensions }
  | { type: "score"; name?: string; instructions?: DecisionContent;
      levels: { label?: string; description?: DecisionContent; extensions?: Extensions }[];   // lowest first
      extensions?: Extensions }
  | { type: "box"; name?: string; instructions?: DecisionContent; extensions?: Extensions };   // where in an image

interface DecisionResponse {
  model?: string;
  answers: (DecisionAnswer | VendorItem)[];
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number;
            cacheReadTokens?: number; extensions?: Extensions };
  extensions?: Extensions;
}

type DecisionAnswer =
  | { type: "boolean"; name?: string; probability: number; extensions?: Extensions }            // of yes
  | { type: "choice"; name?: string; choice: string | boolean;
      probabilities?: { value: string | boolean; probability: number }[]; extensions?: Extensions }
  | { type: "score"; name?: string; score: number;                                               // the expected level
      probabilities?: { level: number; label?: string; probability: number }[]; extensions?: Extensions }
  | { type: "box"; name?: string; box: { top: number; bottom: number; left: number; right: number };
      extensions?: Extensions }                                                                  // fractions from the top and the left
  | { type: "refusal"; name?: string; extensions?: Extensions };
```

- Media parts name their media `source`, as the parts of the chat form do. `detail` is the detail of an image, which OpenAI and OpenRouter take.
- `confidence` isn't a common field: each vendor computes it its own way, so it stays in each answer's extensions under the id of the API, and a writer for another API doesn't pass it on as its own. The id names a format, not a formula: OpenRouter passes on the confidence of each model it routes to, and the servers that share System One's shape compute theirs in more than one way.
- A writer for an API whose answers require `confidence` takes the API's own extension field. Without one, where the API documents its formula, it computes the value from `probabilities`, with n the number of entries and m the most likely entry, the lowest among ties, and n = 1 giving 1:
  - choice, for TypeSafe and Perplexity: (p_m − 1/n) / (1 − 1/n);
  - score, for TypeSafe: max(0, 1 − Σ p_i·|i − m| / D), with D = (1/n)·Σ_i |i − (n − 1)/2|;
  - score, for Perplexity: max(0, 1 − Σ p_i·|i − m| / D), with D = (1/n)·Σ_i |i − m|.
  This is a fixed mapping of values: the vendor's own definition, applied to the vendor's own fields. Otherwise, as for OpenAI and Clef, and when `probabilities` is absent, the confidence is an unmapped item of the kind `required`. TypeSafe's `box` confidence is its extension value, or `null`.

### Answers and questions

- A response reader has no request: it reads answers in the order the body gives, with their names.
- With `options.questions`, a response writer puts the answers in the order of the questions, matching names, and positions for questions without one; writes `name: null` for a question without a name, for OpenAI; takes the labels of score probabilities that lack them from the question's levels; and treats a question without an answer as an unmapped item of the kind `required`, which fails.
- Without it, a writer keeps the form's order; one for OpenAI, whose answers are positional, fails with `AI_UNMAPPED` when an answer was left out by the fallback in the same write.
- A response converted from System One carries the names that the request had in the System One map, such as the `q1`, `q2` of [The mappings](#the-mappings), unless `options.questions` gives the questions.

### The mappings

**The System One family**: `typesafe.systemone`, `openrouter.decisions`, `perplexity.decisions`, and `cloudflare.clef`. Their media parts are the API's own: none for TypeSafe and Clef, `image_url` for Perplexity, and `image_url`, `input_audio`, `video_url`, and `file` for OpenRouter.
- Reading `state` into `input`:
  - a string stays a string;
  - an object, or a list without media parts, is one `json` part;
  - a list with media parts, or with a string that is the whole reference of an asset, is its items as parts: strings as `text`, media parts and assets as media, and other values as `json`;
  - an object that is one media part is that part;
  - a value that holds a media part below its top level, inside an object or a list, is kept whole as a vendor item, so that the media inside it can't reach another API as text.
- Writing `input` into `state`:
  - a string is written as a string;
  - a list of exactly one `json` part as its `data`, and of exactly one `text` part as a string;
  - any other list as a list: text as strings, `json` as its data, and media as the API's parts, or for TypeSafe as asset references;
  - Clef writes what remains after its media move out, and `""` when nothing remains; its lists carry no positions, so media lose their place among the text.
- `questions`, a map → the list of questions in the map's order, each key as `name`. A writer fills a missing name with `q1`, `q2`, and so on, by position; names that repeat, a generated one included, are unmapped items that fail.
  - `noul` → `boolean`; its `criteria.true` → `yes` and `criteria.false` → `no`.
  - `choice` → `choice`: each key of `criteria` → an option's `value`, and its content → `description`; `null` is no description, and a writer writes an option without one as `null`.
  - `score` → `score`: each item of `criteria` → a level: an asset reference as a description of one image, another string as the level's `label`, and other content as its `description`. A writer writes a level with only a label as the string, and with only a description as its content.
  - `box` → `box`, for TypeSafe and OpenRouter; Perplexity's `locate` and other types are vendor items.
  - `instructions`, and the content of criteria, read and are written as `state` is; `null` is absent.
- TypeSafe's and OpenRouter's `assets`: a string of `state`, of a list in it, of instructions, or of criteria that equals the key of an asset → an image part with the asset's bytes. An asset that strings refer to only inside longer text or inside JSON objects stays in the extensions under `assets`, as their references stay in the text; an asset that only image parts took isn't kept, since TypeSafe refuses an asset that nothing refers to. A writer gives each image part a new key, `<image:` and 32 hexadecimal digits and `>`, puts the key where the part was, and merges the assets of its own extensions; TypeSafe takes PNG and JPEG bytes only. OpenRouter's writer writes image parts as `image_url` parts.
- Clef: `images`, `audio`, and `videos` → media parts after the rest of `input`. A writer moves images, audio, and videos of `input` into those lists, whatever the model; the vendor refuses audio and video for models other than Omni.
- Answers: the map → the list in the map's order, each key as `name`. `noul` → `boolean` with `probability`; `choice`'s `choice` and `probabilities` map → the list; `score`'s `score` and `probabilities` map, keyed by level, → the list, each with the label that `legend` gives it, while an entry of `legend` that isn't a string stays in the answer's extensions; `box`; OpenRouter's `refusal`; other types are vendor items. `confidence` → the answer's extensions. A writer builds `legend` from the labels.
- `usage.input_tokens` and `output_tokens` → usage, and OpenRouter's `input_tokens_details.cached_tokens` → `cacheReadTokens`. OpenRouter's `user` → `userId`. Clef's answers come in Cloudflare's envelope, `{ result, success, errors, messages }`.

**`openai.decisions`**
- `model`; `input`: a string stays a string; a list of items → the content of its user messages as parts, `input_text` as `text`, `input_image` as an image with its `detail`, `input_json` as `json`; other items, such as developer and assistant messages and tool calls, are vendor items in their places.
- `questions`, a list, each `name` as it is: `predicate` → `boolean`; `choice` with `choices` `[{ value, description }]` → options; `score` with `levels` `[{ label, description }]` → levels. `instructions` is a string or a list of parts, read as `input` is.
- `safety_identifier` → `userId`.
- Answers: the list, `name: null` as no name. `predicate`'s `probability`; `choice`'s `choice` and `probabilities`; `score`'s `score` and `probabilities`, each `value` as the level and each `label`; `refusal`. `confidence` → the answer's extensions. `usage`'s `input_tokens`, `output_tokens`, `total_tokens`, and `input_tokens_details.cached_tokens`.

### Fields that an API requires

- Requests: `model` and `input` for every API; `instructions` of each question for OpenAI, for Clef, and for OpenRouter's `box`; a `label` for each level for OpenAI.
- Responses: `model` and `usage` for every API; `probabilities` of each choice and score answer for TypeSafe, Perplexity, Clef, and OpenAI; `confidence`, as [The form](#the-form) says; the labels of each level, for the `legend` of TypeSafe, Perplexity, and Clef, and for each score probability of OpenAI.

### What fails without a fallback

- Requests fail on:
  - `yes` and `no` for OpenAI, whose `predicate` has no description of its outcomes; a fallback may fold them into the instructions, as Vercel's and Spring's converters do;
  - `box` for OpenAI, Perplexity, and Clef; vendor questions of another API, such as `locate`; and items of types that the writer doesn't know;
  - boolean option values for the System One family; a level with both a label and a description, or with neither, for it, which has one value for each level;
  - content that the API can't hold: audio, video, and files for OpenAI, TypeSafe, and Perplexity; files for Clef; media other than PNG and JPEG bytes for TypeSafe; URLs for TypeSafe, Perplexity, and Clef, which take bytes; files that only another vendor stores; and, for OpenAI, a `json` part whose data isn't an object or a list of objects, and descriptions that aren't plain text;
  - vendor items of another API in content, such as OpenAI's developer messages, or a value of System One with media nested in it;
  - the extension field `assets` of TypeSafe and OpenRouter, and Perplexity's `mode`, for other APIs, since leaving them out changes what the model sees;
  - fields that the API requires and the form lacks.
- Responses fail on: `refusal` for TypeSafe, Perplexity, and Clef; `box` for OpenAI, Perplexity, and Clef; boolean choices for the System One family; vendor answers of another API; questions without an answer; fields that the API requires and the form lacks.
- Drop: `userId` where the API has no field, image `detail` where it has none, usage details, OpenRouter's `provider`, `session_id`, and `trace`, `confidence`, and the other extension fields of other APIs.

### Normalizations

- TypeSafe's assets get new keys, a multipart request is written as JSON with `data_base64`, and `jpeg` is written as `jpg`.
- OpenAI's `input` stays a string only when it was one. User messages are written with their content as a list of parts, one message for each run of parts between vendor items, so that consecutive user messages merge, and without `type: "message"`.

### The connector

```ts
export const AiDecision = connector("ai-decision/v1", {
  decide: rpc(DecisionRequestSchema, DecisionResponseSchema),
});
```

- `decide` answers with the response, its answers in the order of the questions; vendor errors are `aiError(error)`, and a cancelled call aborts the provider's request, as for `ai-chat/v1`. Decisions take about 100 ms, so the rack's default timeout fits.
- The container gains the kinds `decision.request` and `decision.response`.

### What can go wrong

- A question whose meaning would change in the target, such as described outcomes for OpenAI: `AI_UNMAPPED`, unless the fallback rewrites it.
- An answer with fewer entries than questions, or one the vendor refused: the response holds what the vendor said; a writer given the questions fails rather than move answers onto other questions; a caller matches answers by name or position and treats a missing or refused answer as not answered.
- A vendor's confidence read as another's: not by default, since each stays under the id of its API; a caller that compares confidences across models behind one id, such as OpenRouter's, compares formulas it doesn't know.
- Media inside JSON evidence: kept whole as a vendor item, which fails for other APIs instead of reaching them as text.

### Tests

- Fixtures of each API's requests, responses, and errors, from first-party documentation, cover every line of [The mappings](#the-mappings).
- A round trip through each API gives the fixture back, through the normalizations above.
- Conversions between System One and OpenAI's format, both ways, give the expected bodies, including JSON evidence, images, unnamed questions, refusals, and responses written with and without `options.questions`.
- Every item of [What fails without a fallback](#what-fails-without-a-fallback) reaches the fallback with its default, among them an image nested in Perplexity's JSON state written for OpenAI, and a response without its middle answer written for OpenAI.
- The confidence that a writer computes matches the vendors' documented examples: TypeSafe's 0.70 for a choice and 0.55 for a score, and Perplexity's 0.9255 and 0.7839.
- The connector: a provider and a caller in a rack, with a vendor that the test fakes.

## Evidence

- The APIs were checked on 2026-11-28 against first-party sources: TypeSafe's `openapi.json`, documentation, and `@typesafe-ai/sdk` 0.7.0; OpenAI's `openai-node` 7.65.0, API reference, and guide; OpenRouter's `openapi.json` and guides; Perplexity's `openapi.json`, documentation, and SDK 0.45.0; Cloudflare's model schemas and documentation; and, for the APIs that follow these, Venice's, AI/ML API's, and Vercel's documentation, Kev's source, Ollama's source, and Spring AI 2.1.
- The confidence formulas: TypeSafe documents both of its own; Perplexity's choice formula is TypeSafe's, and its score formula measures distances from the most likely level instead of the middle one; OpenAI and Cloudflare document none. The vendors' examples reproduce under the formulas above.
- No live calls were made, as for the other forms.

## Alternatives

- **System One's keyed map as the form**: OpenAI's questions may be unnamed and repeat names, and its answers come by position.
- **`confidence` as a common field**: a client that set its thresholds on one vendor's confidence would get another's numbers unseen.
- **`yes` and `no` folded into OpenAI's instructions by the writer**: it changes the question's text, which the caller should decide.
- **Asset references inside longer text resolved into parts**: the text would have to be split around each reference, and written back as a list instead of the string it was.
- **OpenAI's Moderation API in the form**: it has no questions of the caller, only a fixed list of categories.
- **More APIs now**: Inception's API stops on 2026-12-28. Venice, AI/ML API, Vercel's two endpoints, Kev, and Ollama serve one of the two shapes, with their own paths, media, and error bodies; their requests may work through `typesafe.systemone` or `openai.decisions`, but no test confirms it, so the reference doesn't claim them until a decision of their own.

## Impact

- `racku/ai` gains the decision form, its modules, `ai-decision/v1`, and two kinds of the container.
- The reference lists the mappings, and the guide shows fallbacks that fold the outcomes of a yes-or-no question into OpenAI's instructions and a level's label and description into one criterion of System One.
- OpenRouter's Decisions API is in alpha, so its mapping may change in a patch version, as [What its version promises](261128_012949-ai-api-formats.md#what-its-version-promises) allows.

## Confirmation

- The Agent accepted this decision on 2026-11-28 under the user's authorization of that day, "You can make the decisions yourself; just keep proper records.", which covers this piece of work only.
- Before accepting, the Agent referred its hard choices to the review model the user designates, Fable. Fable checked the confidence formulas against the vendors' examples, kept the content model, the handling of assets, the question types, `confidence` in the extensions with the computation for the vendors that document it, `refusal`, the two kinds of writers, the connector, and separate ids, and asked for changes that the decision makes:
  - the writing of `state`, and media nested in JSON kept as vendor items, with `assets` and Perplexity's `mode` failing for other APIs;
  - what OpenAI can't hold: JSON that isn't objects, descriptions that aren't text; URLs for the APIs that take bytes;
  - TypeSafe's multipart and headers, and Clef's model in the path and its envelope;
  - `options.questions`, so that answers never move onto other questions;
  - the precedence of assets in criteria, and the empty cases of options and levels;
  - the preconditions of the computed confidence, as a fixed mapping rather than a normalization;
  - the facts of Clef's schemas, image `detail` and cached tokens as common fields, and the APIs that the reference doesn't claim.

## Implementation

- The form and its schemas are in `src/ai/decision/form.ts`; the System One family is one module set up four ways in `src/ai/decision/system-one.ts`; `openai.decisions` is `src/ai/decision/openai.ts`; the ordering of answers and the confidence formulas are in `src/ai/decision/shared.ts`; and the functions in `src/ai/decision/index.ts`. `ai-decision/v1` is `AiDecision` in `src/ai/connectors.ts`, and the container's kinds are in `src/ai/container.ts`.
- Writing each API's fixtures back showed normalizations that [Normalizations](#normalizations) doesn't name, which the tests apply and the reference lists. The Agent records them here, on 2026-11-28, before this decision's first commit, under the authorization of [Confirmation](#confirmation):
  - a `state`, instruction, or criterion that is one whole asset reference, for TypeSafe, or one media part, for Perplexity and OpenRouter, is written as a list of one, since any other list is written as a list;
  - `null` for `instructions`, for a `noul`'s `criteria`, and for `criteria.true` and `criteria.false` is left out;
  - OpenRouter's whole-string asset references are written as `image_url` parts with data URLs, and an asset without `type` with `type: "image"`;
  - Clef's media given as `{ content_type, base64 }` are written as data URLs, and its envelope with `result`, `success`, `errors`, and `messages` where it lacks them;
  - TypeSafe's header for images is worked out again on writing, sent when the request needs it and left out when not;
  - an OpenAI answer without a name is written with `name: null`.
- Rules that the decision's text leaves open, settled in the modules:
  - with `options.questions`, a question without a name matches its generated name, `q1`, `q2`, before its position, so that a System One map that comes back in another order doesn't move answers onto other questions; an answer that matches no question fails by default;
  - option values and score levels that repeat fail, and so does JSON that the target API would read as one of its media parts;
  - readers keep whole what they couldn't write back the same: a score question with a `null` criterion is a vendor item, base64 that doesn't encode back to the same text isn't read into media, and an OpenAI user message with other fields, empty content, or a part that can't be read is a vendor item;
  - error writers keep an error's own status where the API gives that status to its type.
- Facts that the research couldn't settle, handled as follows: Cloudflare's schema puts Clef's images before the state, while the decision puts them after the rest of `input`, which the module followed until [the mappings after the vendor check](261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis) put them before it, as the schema does; TypeSafe's SDK allows `null` levels and its OpenAPI document doesn't, so such questions are vendor items; TypeSafe's object form of `detail` is reported only by others, so its message and code are read and the object kept whole; Perplexity documents four types of errors, and the names written for the others are the module's own; Cloudflare publishes no answer of Clef, so its fixture follows the output schema.
- The guide's example of answering an OpenAI client from TypeSafe passes TypeSafe's `confidence` on through a fallback, since OpenAI requires one and documents no formula, and `test/ai-decision.test.ts` runs it.
- A departure of `src/ai/decision/openai.ts` from this decision, which a check against the vendors' documentation found on 2026-12-05, fixed on that day: an OpenAI question's instructions that were an empty list, or whose parts the fallback all dropped, were written as `instructions: []`, which OpenAI's reference refuses with `minItems: 1`. Since [Fields that an API requires](#fields-that-an-api-requires) requires them, such a question is a `required` item now, which fails.
- **The chat of other vendors,** since 2026-12-28, by [the decision on it](261227_204509-ai-chat-of-other-vendors.md#openrouters-decisions-api), which comes first over [APIs and functions](#apis-and-functions) here: OpenRouter's Decisions API is at `/api/v1/decisions`, and no longer in alpha. And [its rule](261227_204509-ai-chat-of-other-vendors.md#fields-that-set-nothing) comes first over [What fails without a fallback](#what-fails-without-a-fallback): `assets` and `mode` fail for another API only with a value.
- **Fallbacks, since 2026-12-28:** the writers take every answer of a fallback, by [the repair of all writers but those of the chat APIs](261128_012949-ai-api-formats.md#implementation). For the System One family, which holds answers by name, a `{ raw }` answer goes under the name of the one that it replaces, and fails where another answer has that name, which it had replaced without a word.
