# Decision: After checking racku/ai against its vendors' documentation: mappings by endpoint and model, BFL's failed tasks answered with 503, and the media that each vendor takes

Status: accepted

## Background

- On 2026-12-05 the user asked to fix the defects that a review of racku/ai had found, then to check each vendor's documentation and check racku against it again ("显式缺陷先修复，然后核对各厂商文档，重新对照检查"). Eight agents checked the mappings of [Generation formats](261128_063814-ai-generation-formats.md) and [Decision formats](261128_064409-ai-decision-formats.md) against the vendors' current documentation, OpenAPI documents, and SDKs, without calling a vendor. The Agent read again the sources of what this decision acts on, as [Evidence](#evidence) lists.
- Three findings were departures of the code from those decisions, fixed on that day, as their Implementation sections record. The others are places where the decisions' mappings don't match what the vendors take. Some vendors changed after the research of 2026-11-28: BFL made FLUX 3.1 Image generally available on 2026-12-03.
- Requests that the vendor refuses, most with `400` or `422`:
  - BFL's endpoints each have a schema of their own, and those since FLUX 3 refuse unknown fields. `flux-3.1-image`, whose name doesn't begin with `flux-3-`, gets `input_image` fields, `seed`, and `prompt_upsampling`, and its mask fails in racku. `flux-3-image` and `flux-3-image-klein` get `prompt_upsampling`, and `flux-3-video` gets `images`. `flux-tools/erase-v1` and `deblur-v1` take `image`, and `flux-dev` takes `image_prompt`, where racku writes `input_image`.
  - Runway's `video_to_video` models refuse unknown fields too. 11 of the 17 take the source as `promptVideo`, where racku writes `videoUri`, and `gemini_omni_flash_1.1`, `gemini_omni_flash_1.2`, and `kling_4_flash` take reference videos as `{ uri }`, where racku adds `type`.
  - Kling 4.0 doesn't list `settings.audio: "off"`, requires an `id` on each of several references, and takes videos by URL only.
  - Luma refuses a video source without a `video/*` `media_type`, which racku leaves out for a URL whose media type the form doesn't hold.
  - Vertex documents that `gemini-nano-banana-2.1` refuses `seed`, which racku writes from any API's request.
  - xAI's video endpoints have no `aspect_ratio: "auto"`, and its edits and extensions don't take the settings of a generation.
  - Perplexity refuses a `noul` without instructions, `yes`, or `no`. Perplexity and Clef take PNG, JPEG, and WebP images only. OpenRouter refuses audio, video, and files in instructions and criteria.
  - Seedream answers `stream: true` with server-sent events, which racku can't read, after it has generated and billed the images.
  - Stability's `ultra` and `sd3` require `strength` with an image, and `sd3` requires `mode: "image-to-image"` with it. racku writes neither, so a request with a reference, such as one converted from another API, breaks a requirement of their references.
- Polls that BFL says not to make: a task started with `webhook_url` has no `polling_url`, and BFL answers its start with `status: "processing"`, which racku doesn't know. racku polls such a task at `/get_result` on the setting's host, while BFL says to poll only the `polling_url`, which points at the region that holds the task; another host may answer `Task not found`, which ends a task that may still run.
- Answers read wrongly:
  - BFL answers a poll of a task that failed with `503` and the task as its body, which racku reads as an outage, so a caller keeps polling a task that has ended. The `result.sample` of BFL's video endpoints is an MP4, which racku reads as an image.
  - xAI's error bodies are `{ code, error }`, from which racku reads an empty message.
  - Runway's `400` with a `reason` of `SAFETY.*` reads as an invalid request, not as `content_filter`.
  - OpenAI's Decisions API requires `input_tokens_details` and `output_tokens_details` in `usage`. racku writes them only with a cached count, so a response converted from another vendor lacks them, and a client that reads `usage.input_tokens_details.cached_tokens`, as OpenAI's guide says, throws.
- Conversions that change meaning, or fail where the vendor has a field:
  - Luma's `image_ref` is guidance for a new image, up to 9 references. racku writes a reference as the source of an edit, and fails on a second one.
  - Alibaba's video edits take the video as a `media` item of the type `video`, which racku doesn't map.
  - Clef's schemas place images before the state, and racku reads them after it.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them:
  - reliability, since a request that the vendor's documentation refuses fails before racku sends it, with a structured code, and a task that failed reads as failed, not as an outage to retry;
  - maintainability, since what each endpoint or model takes is in one table per vendor, which follows the vendor's documentation.

## Decision

### What changes

- This decision changes the mappings of [Generation formats](261128_063814-ai-generation-formats.md#the-mappings) and [Decision formats](261128_064409-ai-decision-formats.md#the-mappings) as the sections below say. The rest of both, and of [Vendors of racku/ai](261203_231022-ai-vendors.md), stays as it is.
- The tables of endpoints and of model families below are implementation facts: they follow the vendors' documentation as the code does, without a new decision, and the Implementation of this decision records each change. A field or a rule that the tables don't hold still needs a decision.
- An endpoint or a model that a table lacks is written as before this decision, and the vendor's answer says whether it takes the request.

### Black Forest Labs

- `bfl.flux` writes each endpoint with the fields of its schema in BFL's `openapi.json`. A field of the form that an endpoint's schema lacks is unmapped, as for any API: it fails, and `seed`, `enhancePrompt`, and `userId` drop, as [What fails without a fallback](261128_063814-ai-generation-formats.md#what-fails-without-a-fallback) says.
- `enhancePrompt` → `disable_pup`, inverted, where the schema has it, `prompt_upsampling` where the schema has that, and drops where it has neither.
- Inputs, by endpoint:

| Endpoints | Images | Mask |
|---|---|---|
| `flux-3.1-image` | references → `images`, up to 10, or 9 beside a mask | `mask`, of the mode `white` |
| `flux-3-image`, `flux-3-image-klein` | references → `images`, up to 10 | none |
| `flux-tools/erase-v1` | the reference → `image` | `mask`, of the mode `white` |
| `flux-tools/deblur-v1`, `flux-pro-1.0-expand` | the reference → `image` | none |
| `flux-pro-1.0-fill` | the reference → `image` | `mask`, of the mode `white` |
| `flux-tools/outpainting-v1` | the reference → `input_image` | none |
| `flux-dev`, `flux-pro-1.1`, `flux-pro-1.1-ultra`, `flux-pro-1.1-ultra-finetuned` | one reference → `image_prompt` | none |
| `flux-kontext-pro`, `flux-kontext-max`, `flux-2-klein-4b`, `flux-2-klein-9b`, `flux-2-klein-9b-preview` | references → `input_image`, `input_image_2` to `input_image_4` | none |
| `flux-2-pro`, `flux-2-pro-preview`, `flux-2-max`, `flux-2-flex`, and the endpoints that the table lacks | references → `input_image`, `input_image_2` to `input_image_8` | none |

- `resolution` is written in the case of the endpoint's values, such as `4MP` and `2k` for `flux-3.1-image`, as [Normalizations](261128_063814-ai-generation-formats.md#normalizations) writes tiers in the vendor's case.
- BFL's video endpoints answer with a video:
  - `flux-3-video`: `mode` follows the inputs. Frames → `i2v`, with `keyframes`: a first frame alone as one image, and a first and a last frame as a list of two. A source → `v2v`, with `start_video`, which the output continues, so the source's `operation` is `extend` or absent. Otherwise `t2v`. `duration`, `aspectRatio` → `aspect_ratio`, `resolution`, and `audio` → `generate_audio`.
  - `flux-tools/video-edit-v1`: a source → `video`, and `operation` is `edit` or absent. `flux-tools/video-upscale-v1`: a source → `input_video`.
  - Their requests read back the same way, `keyframes` given as `[seconds, image]` pairs aside, which stay in the extensions.
- Tasks:
  - `result.sample` reads as a video output when its URL's path ends with `.mp4` or `.mov`, as the samples of the video endpoints do, and as an image otherwise. A video output is written as `result.sample` too.
  - A poll's answer of `503` whose body is a task, with an `id` and a `status` of BFL's table, reads as that task, as BFL's guide says. It is the one answer of 400 or above that reads as a task, for BFL only, in place of the rule of [APIs and functions](261128_063814-ai-generation-formats.md#apis-and-functions); `readGenerationTask` reads it, and `sendGenerationPoll` and the AI device's `get` answer with it. Another `503` is an error, as before.
  - `pollGeneration` polls a task's `polling_url` only, as BFL requires. A task without one, such as one started with `webhook_url`, whose result BFL delivers to the webhook, has no poll: `pollGeneration` fails with `AI_UNMAPPED`, its one item of the kind `field` at the path `polling_url`. A start's `processing` → `running`.

### Stability AI

- An image to `ultra`, or to `sd3` and its `sd3.` models, makes an image-to-image request, which needs `strength`, from 0 to 1. The form has no such field, so it comes from the request's extensions; without it, it is a `required` item at `strength`, which fails, as [Fields that an API requires](261128_063814-ai-generation-formats.md#fields-that-an-api-requires) gains.
- `sd3` gets `mode: "image-to-image"` with an image, and `aspectRatio` is unmapped there, since Stability takes it for text-to-image only. `mode` follows the inputs, so the reader doesn't keep it in the extensions.

### xAI

- Error bodies in xAI's shape, `{ code, error }` with a string `error`, read with `error` as the message and `code` as the code, beside OpenAI's shape, which reads as before. `529` reads as `overloaded`, as xAI's SDK reads it. `writeError` writes xAI's shape.
- `xai.videos`:
  - `aspectRatio: "auto"` is unmapped, and fails, as for Veo, since xAI's video endpoints have no `auto` and use `16:9` without a ratio.
  - `/videos/edits` takes `prompt`, `model`, `video`, and `user`: `duration`, `aspectRatio`, `resolution`, frames, and references are unmapped there.
  - `/videos/extensions` takes `prompt`, `model`, `video`, and `duration`, the seconds that the extension adds: `aspectRatio`, `resolution`, frames, and references are unmapped there, and `userId` drops.

### Seedream

- `sendGeneration`, and with it the AI device's `start`, fail with `AI_UNMAPPED` before sending an `ark.images` request whose body has `stream: true`, its one item of the kind `field` at the path `stream`, since the answer would be an event stream that `readGenerationTask` doesn't read. `writeGenerationRequest` keeps the field, for a caller that reads the stream itself.

### Luma

- A video's `media_type` is the media's own, or the one that its URL's path ends with: `.mp4` → `video/mp4`, `.mov` → `video/quicktime`, `.webm` → `video/webm`. A video without either is a `required` item, which fails.
- Images:
  - references → `image_ref`, up to 9, or 8 beside a source, each `{ url }`, `{ data, media_type }`, or `{ file_id }`; `image_ref` reads as references;
  - a source → `source`, with `type: "image_edit"`, and a reference no longer makes an edit;
  - `format` → `output_format`, `png` or `jpeg`;
  - `resolution` and `duration` are unmapped, and fail, since Luma's options for them are video options;
  - `model` may be absent, for Luma's default, `uni-1`.
- `prompt` is required, as Luma's guides say for images and videos.

### MiniMax and Wan

- MiniMax: `prompt` is required. A text-to-video request, without frames, requires `aspectRatio`, and `auto` is unmapped there, since MiniMax's text-to-video takes no `adaptive`.
- Wan: a source → a `media` item of the type `video`, by URL, as Alibaba's video edits take it, and such an item reads as a source.

### Runway

- Models by family, by the start of their names:

| Family | Source | Reference videos |
|---|---|---|
| `aleph` | `videoUri` | none |
| `gemini_omni`, `kling_4` | `videoUri` | `{ uri }` |
| the others, such as `seedance2`, `hailuo3`, `klingO3`, and `wan3` | `promptVideo` | `{ type: "video", uri }` |

- Both `videoUri` and `promptVideo` read as a source.
- A `400` whose `reason` begins with `SAFETY.` or `INPUT_PREPROCESSING.SAFETY.` reads as `content_filter`, with the reason as its code. `content_filter` whose code has that form is written as a `400` with the code as `reason`; another `content_filter` is written as before.

### Kling

- `audio: false` → `settings.audio: "off"` for the models whose documentation lists `off`, Kling 2.6 and 3.0 Omni. For the others it is an unmapped value, which fails.
- Each reference without an `id`, in a request with several, gets one, `image_1`, `image_2`, and so on in their order, skipping the ids that other inputs hold, since Kling 4.0 requires an id on each of several references.
- A video of bytes is unmapped, and fails, since Kling takes videos by URL.

### Gemini images and Veo

- `google.images`:
  - `seed` drops, and a request's `generationConfig.seed` stays in its extensions, since Vertex documents that `gemini-nano-banana-2.1` refuses it;
  - `aspectRatio: "auto"` is written by leaving `aspectRatio` out, as for Luma, since the models then choose the ratio from the references.
- `google.veo`: `referenceType` reads in any case, as Google's SDK sends `ASSET` and `STYLE`, and is written in lowercase, as the REST reference has it.

### OpenAI Images

- `user`, which OpenAI uses when `safety_identifier` is absent, reads as `userId` then.
- An edit whose inputs are only a mask or a markup is a `required` item at `images`, which fails.

### Decision APIs

- OpenAI: a response's `usage` always has `input_tokens_details`, with `cached_tokens` from `cacheReadTokens` and `cache_write_tokens`, and `output_tokens_details`, with `reasoning_tokens`. A count that neither the form nor the extensions give is 0, as racku's writer for OpenAI's Responses API writes it.
- Perplexity: a `boolean` question needs `instructions`, `yes`, or `no`, which [Fields that an API requires](261128_064409-ai-decision-formats.md#fields-that-an-api-requires) gains: without any of them, it is a `required` item at its `instructions`.
- Perplexity and Clef take image bytes of PNG, JPEG, and WebP only, and other images fail, which [What fails without a fallback](261128_064409-ai-decision-formats.md#what-fails-without-a-fallback) gains.
- OpenRouter: audio, video, and file parts in instructions or criteria fail, since OpenRouter refuses them there on every model. Image parts there are written, since some of its models take them. An image `detail` that OpenRouter doesn't list, such as OpenAI's `original`, drops.
- Clef: images read before the rest of `input`, where its schemas place them.
- TypeSafe: a token count that its answer gives as `null` is written back as `null` for TypeSafe. For another API it is a missing count, which fails where that API requires one, as before.

### Tests

- Each change has a test that names the vendor's documentation it follows, through the path that callers take: the API's readers and writers, conversions from another API, and for BFL's `503` and Seedream's stream, `sendGenerationPoll`, `sendGeneration`, and the AI device, against a vendor that a test serves.
- Tests that pin the mappings that this decision replaces change with it, as [When a test may change](261118_011457-changing-tests.md) allows once a decision that covers the change is accepted.

## Evidence

- Read again by the Agent on 2026-12-05:
  - BFL's `https://api.bfl.ai/openapi.json`: the endpoints, their fields, which of them forbid unknown fields, and the status values; its release notes, for FLUX 3.1 Image of 2026-12-03; its FLUX 3 guide, "A failed task can come back as HTTP `503` with a normal JSON body. Read `status` from the body before treating a `503` as a retryable outage.", and the video samples as MP4 URLs.
  - Runway's `https://docs.dev.runwayml.com/openapi.json`, version `2024-11-06`: the source field and the reference videos of each model, and the `reason` of a `400`.
  - Kling's `https://kling.ai/document-api/api/video/4-0/video-omni.md`: `settings.audio` as `native` or `original`, "The id field is required when multiple middle_frame or refer_image inputs are provided.", and videos by URL.
  - Luma's guides at `https://docs.agents.lumalabs.ai/`: "`image_ref` is not image editing", up to 9 references, `output_format`, `uni-1` as the default model, and "source.url and source.data both require a video/* source.media_type".
  - Vertex's page of `gemini-nano-banana-2.1`: "Setting any of these parameters returns an API error." for `seed`, among others.
  - Google's discovery documents of the Gemini API, revision 20261204, and of Vertex AI, revision 20261201, and `@google/genai` 3.7.0, whose converter sends `ASSET` and `STYLE` unchanged.
  - xAI's reference at `https://docs.grok.com/developers/rest-api-reference/inference/videos`, and its SDK `@grok/sdk` 0.2.13, which reads errors as `{ code, error }` too.
  - OpenAI's reference of `POST /v1/decisions`: `usage` with `input_tokens_details` and `output_tokens_details`, and question instructions with `minItems: 1`.
  - Alibaba's reference of its video edits: "`video`: Required. The video to be edited.", in `input.media`.
  - BytePlus's page of Seedream's streaming answers, Perplexity's `decisions.md`, OpenRouter's guide to multimodal decisions, and Cloudflare's schemas of `clef` and `clef-flash`.
- From the agents' reports, with the quotes they gave:
  - MiniMax's required prompt and the `ratio` of its text-to-video; Kling 2.6's and 3.0 Omni's `off`; and TypeSafe's SDK 0.7.0, which types token counts as `number | null`;
  - Stability's references of Stable Image Ultra, "The `strength` parameter is required when `image` is provided.", and of Stable Diffusion 3.5, "image-to-image requires the `prompt`, `image`, and `strength` parameters", with `mode` "must be set to `image-to-image`";
  - BFL's page of FLUX 3.1 Image, "When you pass `webhook_url` (and optional `webhook_secret`), submit returns `status: "processing"` without a `polling_url`", and its integration guidelines, "you **must** use the `polling_url` returned in the initial request response". `AsyncWebhookResponse` in BFL's `openapi.json`, which the Agent read, has `id`, `status`, and `webhook_url`, and no `polling_url`.

## Alternatives

- **Leave the mappings as they are**: the vendors refuse the requests with `400` or `422`, which callers get as `AI_VENDOR`. A conversion from another API, which is what racku/ai is for, fails at the vendor on fields that racku knows the target can't take, and a failed BFL task is retried as an outage.
- **Rules by the start of a name only, as before**: BFL's names don't follow its schemas, since `flux-3.1-image` doesn't begin with `flux-3-` and `flux-3-video` takes none of `flux-3-image`'s inputs. Runway's and Kling's differences do follow their model families, so those keep rules by name.
- **Read the vendors' OpenAPI documents when racku runs**: a request to each vendor's site before the first call, documents that racku would have to trust, and vendors such as Kling that publish none.
- **Keep BFL's `503` an error, and let the caller read its body**: every caller of BFL would need to know BFL's statuses, which is what the reader is for.
- **Keep polling a BFL task without `polling_url` at `/get_result` on the setting's host**: BFL says not to build that URL, and a host that doesn't hold the task may answer `Task not found`, which ends a task that may still run.
- **Default Stability's `strength`**: Stability documents no default, and the value decides how much of the image the output keeps, which racku can't choose for the caller.
- **For OpenAI's usage details, fail without counts, or leave them out**: the first fails every response converted from another vendor, and the second breaks clients that follow OpenAI's guide. 0 is what racku's Responses writer writes already.
- **Keep a single Luma reference as the source of an edit**: a Luma request with `image_ref` would come back as an edit of its reference, and two to nine references would keep failing.
- **Write Gemini's `seed`**: Vertex documents an error for it on its recommended model, and the form's `seed` drops wherever the API takes none.

## Impact

- Requests that the vendors' documentation refuses fail in racku, with `AI_UNMAPPED` and the item, before they cost a call; BFL's failed tasks read as failed; and the readers keep more of what the vendors send.
- The tables go stale as the vendors add endpoints and models. An endpoint or a model that a table lacks gets the mapping that it had before this decision, which the vendor may refuse, as now; the tables follow the vendors' documentation as implementation facts, without a new decision.
- Some conversions change: an image edit from an API that gives its image as a reference, such as OpenAI's, reaches Luma as a new image that the reference guides, unless the caller gives the image the role `source`. A converted Stability image-to-image request needs a `strength`, through the extensions or a fallback.
- A caller that polls a BFL task by its id alone, without the `polling_url` that the start's task keeps in its extensions, fails, where it polled BFL's default host before.
- The reference's sections of each API, `docs/reference/ai.md`, change with the code.
- Left as they are, until a live call or the vendor's documentation settles them:
  - whether Gemini's image models refuse `candidateCount` above 1, and whether Volcengine refuses Seedance's `seed`;
  - whether Clef's models other than Omni refuse audio and video, which racku writes;
  - `aigc_watermark`, which MiniMax's international reference lacks and its reference for China has;
  - Wan's `audio` and `ratio`, which some of its models don't list, and xAI's `GET /v1/images/{id}`, which xAI's SDK says isn't live yet;
  - fields that a vendor would probably ignore, such as BFL's other fields on endpoints that don't forbid unknown fields;
  - durations that aren't whole seconds, for the APIs that take whole seconds;
  - cosmetic differences: xAI's alternate spellings `image_url` and `"8"`, Runway's `mode` and the costs of its answers, Kling's code 1305, Luma's error codes without a type, TypeSafe's error bodies without `detail`, Clef's data URLs in capitals, Gemini's codes for billing, and `/v1beta` beside Google's `/v1`.

## Confirmation

- The user accepted this decision on 2026-12-06, answering the request to review the draft, which the Agent would implement once the user confirmed it: "决策允许" ("the decision is allowed"). The Agent recorded the draft as accepted without revising it.
- The same answer leaves live calls to the vendors, with keys of the user's, for the user to decide later, so what [Impact](#impact) leaves as it is until a live call settles it stays so.

## Implementation

- Black Forest Labs, in `src/ai/generation/bfl.ts`:
  - `ENDPOINTS` is the table of endpoints, from BFL's `openapi.json`, version `0.0.1`, as the Agent read it on 2026-12-05: each endpoint's fields, its field of `enhancePrompt`, its references and how many it takes, with a mask and without, its formats and tiers, and for the video endpoints the keyframes and the field of the source.
  - `byName()` writes an endpoint that the table lacks by the rules by name of before this decision, as [What changes](#what-changes) says. The last row of the inputs table, "the endpoints that the table lacks", is read with it: their references go to `input_image` to `input_image_8`, and those of endpoints whose names begin with `flux-3-` to `images`.
  - `tierOf()` writes a tier in the case of the endpoint's values. `readMode()` and `writeInputs()`, with `writableFrame()` and `writableMask()`, read and write the modes of `flux-3-video`, and `isVideo()` tells a video's sample by its URL's path.
  - `answersTask()` takes a `503` whose body has a string `id` and a status of BFL's table for a task, and `poll()` fails with `AI_UNMAPPED` for a task without a `polling_url`.
- `GenerationModule`, in `src/ai/generation/shared.ts`, gains `answersTask()` and `unreadable()`, which `isTaskAnswer()` and `unreadableField()` of `src/ai/generation/index.ts` call for `src/ai/vendors.ts`:
  - `taskOf()` reads a poll's answer of 400 or above that `answersTask()` takes as the task, and any other as an error, as before;
  - `sendGeneration()` fails before sending a request whose body holds a field that `unreadable()` names: Seedream's `stream: true`, from the request's extensions or the setting's `body`.
- Stability: `givesImage()`, in `src/ai/generation/stability.ts`, decides whether an image makes a request image to image. `writeRequest()` then writes `sd3`'s `mode`, settles its `aspectRatio` as unmapped, and requires `strength` unless the extensions give it.
- xAI, in `src/ai/generation/xai.ts`:
  - `readError()` and `writeError()` read and write `{ code, error }`, and read OpenAI's shape as before.
  - `VIDEO_FIELDS` holds the fields of each video endpoint, which `videoEndpoint()` chooses before anything is written; `slotOf()` places an input at the endpoint.
  - The lists of what an edit and an extension take are read as whole lists, so `audio`, which neither names, fails there too.
- Luma, in `src/ai/generation/luma.ts`: `IMAGE_MAPPED` and `VIDEO_MAPPED` are the fields of an image and of a video; `readReferences()` reads `image_ref`; `FORMATS` holds the values of `output_format`; and `videoTypeOf()` gives a video's media type from its URL's extension, in any case.
- MiniMax, in `src/ai/generation/minimax.ts`: text-to-video is a request whose `content` is text alone. The decision's "without frames" is read as without frames or references, since MiniMax's reference defines text-to-video by its text alone, and its reference-to-video takes `adaptive`, as MiniMax's own example in the fixture `minimaxReferences` does.
- Wan: the table `MEDIA` of `src/ai/generation/alibaba.ts` holds `video`, the source.
- Runway, in `src/ai/generation/runway.ts`: `FAMILIES`, `OTHERS`, and `familyOf()` hold the table of model families, from Runway's `openapi.json`, version `2024-11-06`, and `placeOf()` writes reference videos by family. `REFUSED`, `readError()`, and `writeError()` read and write moderation's `400`.
- Kling, in `src/ai/generation/kling.ts`:
  - `SILENT` held the models whose pages list `off`, until [the decision on Kling's audio by endpoint and model](261206_070557-ai-audio-by-model-and-wan-edits.md#klings-audio) replaced it with `SOUNDS_BY_ENDPOINT`, a table by endpoint and model. The pages, as the Agent read them again on 2026-12-06, list `off` for `kling-2.6`, `kling-3.0`, `kling-3.0-omni`, and `kling-o1`. The decision names Kling 2.6 and 3.0 Omni; the pages of 3.0 Omni hold the text-to-video of `kling-3.0`, which lists `off`, and the page of O1 lists `off` beside `original`. Kling 4.0's page lists `native` and `original`.
  - `urlOf()` refuses a video of bytes, and `identify()` gives several references their ids.
- Gemini and Veo: `src/ai/generation/google-images.ts` neither reads nor writes `generationConfig.seed`, and leaves out `aspectRatio: "auto"`; `readReference()`, in `src/ai/generation/google-veo.ts`, lowercases `referenceType`.
- OpenAI Images, in `src/ai/generation/openai-images.ts`: `readRequest()` reads `user` without `safety_identifier`. `writeRequest()` fails an edit without images as a `required` item at `images`, whatever its other inputs are, as [Fields that an API requires](261128_063814-ai-generation-formats.md#fields-that-an-api-requires) says of every field that an API requires; an edit whose inputs are only a mask or a markup is one.
- Decision APIs:
  - `writeUsage()`, in `src/ai/decision/openai.ts`, always writes both details, and the extensions' counts after them.
  - In `src/ai/decision/system-one.ts`, `WEB_IMAGES` holds the image types that Perplexity and Clef take, and `imageUrl()` checks an image's type and its `detail`. OpenRouter's profile lists the details `auto`, `low`, and `high`, and takes only images in instructions and criteria; Perplexity's `boolean` questions require their instructions; `moveOut()` refuses Clef's other images; `readClefMedia()` reads Clef's images before the rest of `input`; and TypeSafe's `null` counts aren't required.
  - Their tests, in `test/ai-decision.test.ts`, name the documentation that they follow, and the tests that pinned OpenAI's usage without details, the images, and Clef's order changed with them.
  - Left as they are: OpenRouter's reader reads any `detail`, which its writer drops where OpenRouter doesn't list it; `image/jpg`, which isn't a registered type, fails for Perplexity and Clef; and Perplexity's `boolean` question counts `instructions`, `yes`, or `no` as given whenever it has the field, even an empty list.
- Tests:
  - Each API's tests, in the test file of its module, name the documentation that they follow. `test/ai-vendors.test.ts` and `test/ai-generation-connector.test.ts` hold the tests through `sendGenerationPoll()`, `sendGeneration()`, and the AI device.
  - BFL's `503` is tested through `sendGenerationPoll()` with a `fetch` of the test's own, and not against a vendor that a test serves, since a poll of BFL goes only to a `polling_url` on BFL's hosts over HTTPS, which no served vendor is; the AI device's `get` calls `sendGenerationPoll()`. Seedream's stream is tested through `sendGeneration()`, and through the AI device against a served vendor.
  - The tests that pinned the mappings that this decision replaces changed with them: BFL's fields, inputs, and polls by an id alone, also in `test/ai-endpoints.test.ts`; Stability's `mode`, which the reader no longer keeps; xAI's errors and video fields; Luma's image edits and its types; MiniMax's requests without a ratio, also the request of `minimax.videos` in the test of the keys' headers in `test/ai-vendors.test.ts`; Wan's sources by URL; Runway's `promptVideo`; and Gemini's `seed` and its `auto`.
  - Fixtures: `F.sd3` lost its part `mode: text-to-image`, since the writer writes `mode` only with an image, and the status of `F.webhookStart` is `processing`, as BFL's page of FLUX 3.1 Image gives it.
- Found while implementing, and left as they are, since no section above decides them; [a later decision](261206_070557-ai-audio-by-model-and-wan-edits.md) decides the first three:
  - Kling's `audio: true` is written as `native` for every model, though O1's page lists no `native`, and the pages of 3.0 Turbo, 2.5 Turbo, and the text and image to video of 4.0 and 4.0 Flash list no `settings.audio`.
  - xAI's reference lists no `generate_audio` for its generations either, which the writer writes there as [Generation formats](261128_063814-ai-generation-formats.md#the-mappings) maps it; a source that only a fallback's replacement adds doesn't make an edit, since the endpoint is chosen first, so the replacement fails; and the `param` of an error in OpenAI's shape has no place in xAI's.
  - A converted edit carries `operation: "edit"`, which has no field at Wan, and fails there.
  - Luma's frames are written to `video.start_frame` and `video.end_frame` for images too.
  - Readers read some of what the writers refuse: Kling's video as base64 reads as bytes, and a Runway body with both `videoUri` and `promptVideo`, which no schema allows, reads as two sources, of which the writer fails the second.
