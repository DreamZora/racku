# Decision: The generation form of racku/ai, for images and videos, and its converters for fourteen vendor APIs

Status: accepted

## Background

- [racku/ai](261128_012949-ai-api-formats.md) fixes what the forms share: media, extensions, vendor items, fallbacks, trust, the container, and errors. This decision fixes the form of image and video generation, which the user asked for: "research image- and video-generation API formats of major vendors, abstract the common parts into an intermediate format, put differences in extension fields, and convert from the intermediate format into each vendor's format."
- The research of 2026-11-28, which [Evidence](#evidence) records, found:
  - **What is gone**: OpenAI's Videos API and every Sora model shut down on 2026-09-24; Veo on the Gemini API shut down by 2026-10-22, and lives on only in Vertex AI; Imagen's `:predict`, DALL·E, and `gpt-image-1` are retired; Luma's Dream Machine API is being retired for its Agents API; Midjourney has no public API.
  - **Two lifecycles**: OpenAI's Images API, Gemini's image models, Stability, xAI, and Seedream answer the request itself. BFL and every video API start a **task**, which the caller polls, and some call a webhook. A start answers with an id; a poll answers with a status and, once the task has succeeded, the outputs as URLs or bytes.
  - **More than a body**: BFL, Gemini, Veo, and Kling put the model in the path; Stability takes only `multipart/form-data`, and OpenAI's edits take it too; Runway and Alibaba need protocol headers; BFL answers with the URL to poll.
  - **The same concepts, in other shapes**: dimensions as `"WxH"`, `"W*H"`, pixels as `"W:H"`, or a tier and an aspect ratio; durations as numbers, `"5s"`, or `-1` for the model's choice; statuses such as `succeed`, `SUCCEEDED`, `Ready`, `done`, and `completed`; times as Unix seconds, milliseconds, ISO 8601, and strings in UTC+8; masks that mark what to change by transparency or by white.
  - **Inputs converge on media with roles**: first frame, last frame, reference images, videos, and audio, the video to edit or extend, and masks.
- Goals: extensibility, since each vendor is a module of its own; reliability, since every value that has no equivalent passes the fallback, every task ends in a status that a caller can act on within its own bound, and no credential leaves for a host the caller didn't choose; observability, since statuses and errors keep the vendor's values.

## Decision

### APIs and functions

| Id | API | Base URL | Requests | Lifecycle |
|---|---|---|---|---|
| `openai.images` | OpenAI Images | `https://api.openai.com/v1` | `POST /images/generations`, `POST /images/edits` | answers at once |
| `google.images` | Gemini `generateContent` with an image model | `https://generativelanguage.googleapis.com/v1beta`, or Vertex's `…/v1/projects/{project}/locations/{location}/publishers/google` | `POST /models/{model}:generateContent` | answers at once |
| `stability.images` | Stability AI's Stable Image API | `https://api.stability.ai/v2beta` | `POST /stable-image/{endpoint}` | at once, or a task for the endpoints that answer later: `GET /results/{id}` |
| `bfl.flux` | Black Forest Labs' FLUX API | `https://api.bfl.ai/v1`, or a regional host | `POST /{model}` | task: `GET` the `polling_url` it answers with |
| `xai.images` | xAI's images | `https://api.x.ai/v1` | `POST /images/generations`, `POST /images/edits` | at once, or a task when `deferred`: `GET /images/{id}` |
| `ark.images` | Seedream on Volcengine Ark and BytePlus ModelArk | `https://ark.cn-beijing.volces.com/api/v3`, or `https://ark.ap-southeast.bytepluses.com/api/v3` | `POST /images/generations` | answers at once |
| `google.veo` | Veo on Vertex AI | `https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/google` | `POST /models/{model}:predictLongRunning` | task: `POST /models/{model}:fetchPredictOperation` |
| `runway.videos` | Runway's API | `https://api.dev.runwayml.com/v1` | `POST /text_to_video`, `/image_to_video`, `/video_to_video` | task: `GET /tasks/{id}`; cancel: `DELETE /tasks/{id}` |
| `kling.videos` | Kling AI, the design with the model in the path | `https://api-singapore.klingai.com`, or `https://api-beijing.klingai.com` | `POST /text-to-video/{model}`, `/image-to-video/{model}`, `/omni-video/{model}` | task: `GET /tasks?task_ids={id}` |
| `minimax.videos` | MiniMax's video generation, version 2 | `https://api.minimax.io` | `POST /v2/video_generation` | task: `GET /v2/query/video_generation/{id}`; cancel: `DELETE /v2/video_generation/{id}` |
| `luma.generations` | Luma's Agents API | `https://agents.lumalabs.ai/v1` | `POST /generations` | task: `GET /generations/{id}` |
| `ark.videos` | Seedance on Volcengine Ark and BytePlus ModelArk | as `ark.images` | `POST /contents/generations/tasks` | task: `GET /contents/generations/tasks/{id}`; cancel: `DELETE` the same |
| `alibaba.videos` | Wan 2.7 and later, and HappyHorse, on Alibaba Cloud Model Studio | `https://{workspace}.{region}.maas.aliyuncs.com/api/v1`, or `https://dashscope-intl.aliyuncs.com/api/v1` | `POST /services/aigc/video-generation/video-synthesis` | task: `GET /tasks/{id}`; cancel: `POST /tasks/{id}/cancel` |
| `xai.videos` | xAI's videos | `https://api.x.ai/v1` | `POST /videos/generations`, `/videos/edits`, `/videos/extensions` | task: `GET /videos/{id}` |

- `readGenerationRequest(api, http)` and `writeGenerationRequest(api, request, options?)`: between the form's requests and [HTTP requests](#http-requests-and-responses).
- `readGenerationTask(api, http)` and `writeGenerationTask(api, task, options?)`: between the form's tasks and HTTP responses. Every answer of a generation API with a status below 400, a result that comes at once included, reads as a task. An answer with a status of 400 or above isn't a task: `readGenerationTask` fails with `AI_INVALID`, naming the status, and `readError` reads it.
- `pollGeneration(api, task)` and `cancelGeneration(api, task)`: the HTTP request that asks for a task's state now, and the one that cancels it, from its id and its extensions; `undefined` for an API that answers at once, for one without a cancel, and, for a cancel, as [The connector](#the-connector) says. A task without the id that the API polls with fails with `AI_INVALID`.
- `convertGenerationRequest(from, to, http, options?)` and `convertGenerationTask(from, to, http, options?)`.
- `readError` and `writeError` of [Errors](261128_012949-ai-api-formats.md#errors) cover the fourteen APIs.
- Options of the writers: `fallback`; and, for `writeGenerationTask`, `answer`: `"get"` by default, the API's answer to a poll, or `"start"`, its answer to the request that started the task, which differs for most APIs that run tasks.

### HTTP requests and responses

The writers return, and the readers take, descriptions of HTTP messages, since a request of these APIs depends on more than its body:

```ts
interface AiHttpRequest {
  method: "GET" | "POST" | "DELETE";
  path: string;                       // below the API's base URL, with its query; or an absolute URL that the vendor gave, such as BFL's polling_url
  headers?: Record<string, string>;   // the vendor's protocol, such as x-runway-version; lowercase names; never credentials
  body?: Record<string, unknown>;     // a JSON body
  multipart?: AiHttpPart[];           // or a multipart/form-data body, in order
}
type AiHttpPart =
  | { name: string; value: string }
  | { name: string; data: Uint8Array; mediaType: string; filename?: string };
interface AiHttpResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;                      // JSON, or a Uint8Array for an answer of bytes
}
```

- `toRequest(base, http, init?)` makes a `Request` for `fetch`: the URL from the base and the path, the body as JSON text or `FormData`, the headers of `init`, such as credentials, its `signal`, and `redirect: "error"`, so that credentials never follow a redirect. `fromRequest(request, prefix?)` reads a `Request` into a description, its path without `prefix`. `toResponse(http)` and `fromResponse(response)` do the same for responses. A device calls the vendor with them and its own credentials; `racku/ai` still calls no one.
- **Hosts**: an absolute `path` must be `https`, and its host the base's or one that an API answers with absolute URLs on, which only BFL does: hosts below `bfl.ai`. `toRequest` fails with `AI_INVALID` otherwise, and `pollGeneration` checks BFL's `polling_url` the same way before it uses it, since a caller of `get` hands the provider the task and its extensions.
- Writers percent-encode every model and id that they put into a path or a query.
- `fromRequest` keeps `content-type`, `accept`, and the protocol headers that the modules name, and no others: never `authorization`, `x-key`, `x-goog-api-key`, `x-api-key`, or `cookie`.
- `fromRequest` and `fromResponse` read at most `maxBytes`, 64 MiB by default, and fail with `AI_LIMIT` beyond. A body is JSON when its content type is JSON, multipart when it is `multipart/form-data`, and bytes otherwise; JSON that doesn't parse fails with `AI_INVALID`.
- The descriptions are plain data, and no kind of the container holds them: they hold vendor values, not forms.
- The decision of the decision formats uses the same descriptions.

### The form

```ts
interface GenerationRequest {
  output: "image" | "video";      // what to generate; other values may come in later versions
  model?: string;
  prompt?: string;
  negativePrompt?: string;
  inputs?: (GenerationInput | VendorItem)[];
  operation?: "edit" | "extend";  // what to do with the source input, where the API asks
  count?: number;                 // how many outputs
  width?: number;                 // exact dimensions, in pixels, both or neither
  height?: number;
  aspectRatio?: string;           // "16:9", or "auto" for the model's choice
  resolution?: string;            // a tier, in lowercase: "1k", "2k", "720p", "1080p", "4k"
  duration?: number;              // seconds; with operation "extend", what the extension adds
  seed?: number;
  quality?: string;               // "auto", "low", "medium", "high", and the higher values of a vendor
  format?: string;                // the media type of the outputs, such as "image/png" or "video/mp4"
  background?: "auto" | "transparent" | "opaque";
  audio?: boolean;                // a soundtrack in a generated video
  watermark?: boolean;            // a visible mark
  enhancePrompt?: boolean;        // the vendor's rewriting of the prompt
  userId?: string;                // an opaque id of the end user
  callbackUrl?: string;           // a webhook that the vendor calls when the task ends
  extensions?: Extensions;
}

interface GenerationInput {
  type: "image" | "video" | "audio";
  role: "reference" | "first_frame" | "last_frame" | "source" | "mask" | "style";
  media: Media;
  maskMode?: "alpha" | "white";   // for a mask: what marks the area to change
  extensions?: Extensions;
}

interface GenerationTask {
  id?: string;                    // the id, or for Veo the operation's name, that polls it
  model?: string;
  status?: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progress?: number;              // 0 to 1
  outputs?: (GenerationOutput | VendorItem)[];
  error?: AiError;                // why it failed
  createdAt?: number;             // Unix time in seconds, with a fraction for milliseconds
  updatedAt?: number;
  usage?: GenerationUsage;
  extensions?: Extensions;
}

type GenerationOutput =
  | {
      type: "image" | "video" | "audio";
      media: Media;               // a URL, often signed and short-lived, or the bytes
      width?: number;
      height?: number;
      duration?: number;
      seed?: number;
      revisedPrompt?: string;     // the prompt as the vendor rewrote it
      extensions?: Extensions;
    }
  | { type: "text"; text: string; extensions?: Extensions };   // text a model wrote with its images

interface GenerationUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  extensions?: Extensions;
}
```

- Roles: `reference` is media the output draws on, which is also how APIs that don't separate the two take an image to edit, such as OpenAI's `image[]` and Gemini's images; `first_frame` and `last_frame` are frames that a video starts or ends with; `source` is a whole video or image that the output edits or extends; `mask` marks what to change in a source or a reference; `style` is media whose style the output takes. A role that the form doesn't know, such as Kling's middle frames, Wan's `driving_audio`, or Veo's camera controls, stays in a vendor item or the extensions.
- `maskMode`: `alpha` where transparent pixels mark the area to change, as OpenAI's masks do; `white` where white pixels do, as Stability's and BFL's do. Readers of those APIs set it. A writer for one of them treats a mask of the other mode as unmapped, which fails; a mask without a mode is written as it is. Veo's own `maskMode`, such as `insert` or `outpaint`, stays in the input's extensions.
- `operation`: readers set it only where the API states it: Veo's `task`, Seedance's `omni_reference_task_type`, xAI's endpoints, `/videos/edits` as `edit` and `/videos/extensions` as `extend`, and Luma's type `video_edit` as `edit`. Without it, Veo infers edit or extend from a mask, and xAI's and Luma's writers write an edit.
- The lists `inputs` and `outputs` keep their order, which several vendors cite by position, such as "Image 1" or `<IMAGE_0>`.
- `width` without `height`, or the reverse, doesn't fit the form, so a writer fails with `AI_INVALID`.
- `status` is absent when a vendor reports a status that the reader doesn't know, which stays in the extensions; a caller treats such a task as not ended and keeps polling within its own bound. A start that reports no status reads as `queued`.
- A task that answers at once has no id. `failed` is what a vendor reports in an answer below 400, such as BFL's moderated tasks; the API's error answers are errors, not tasks.
- A task that a vendor refused, or whose outputs it filtered, fails with an error of the type `content_filter`, which this decision adds to the error form's types: a vendor's moderation, Veo's answer without videos and with `raiMediaFilteredCount` above 0, and Stability's `finish_reason: "CONTENT_FILTERED"`, whose blurred image stays in `outputs`. A task that a vendor let expire fails with the type `timeout` and the code `expired`. A task with fewer outputs than asked for, and the vendor's counts in the extensions, has succeeded.
- Tasks have two times, so they are `createdAt` and `updatedAt`, while the chat form's response has one, `created`.

### Fields that an API requires

- `model`, for every API, and, for MiniMax, `resolution` and `duration`: a request without them gives an unmapped item of the kind `required`. The model picks the path where the API has it there.
- Tasks: `status`, for every API, and, for the answers of APIs that run tasks, `id`, which a client polls with. Unlike the ids of chat responses, a writer doesn't make one up: a task's id refers to state that the vendor keeps, which [Equivalents and fallbacks](261128_012949-ai-api-formats.md#equivalents-and-fallbacks) makes fail by default. A writer fills the times that an answer requires and the task lacks with the current time.

### The mappings

Each line names the vendor field of a common field, or of an input. Dimensions take the vendor's separator, tiers its case, durations its type, and aspect ratios its word for `auto`, such as `adaptive`. Media go as the API takes them: a URL, bytes as base64 or a data URL, or a file of the API's vendor by its id; media that the API can't take is an unmapped item. Whether an API has a field is judged for the API, not for each of its models, and the vendor checks the rest, except where a mapping says otherwise.

**`openai.images`**
- A request with inputs goes to `/images/edits` as JSON; the reader also reads the multipart edits, with numbers and booleans parsed in the fields that hold them.
- `prompt`, `model`, `count` → `n`, `width`×`height` → `size` `"WxH"`, `quality`, `format` → `output_format` (`png`, `jpeg`, `webp`, `gif`, and `svg` as `image/svg+xml`), `background`, `userId` → `safety_identifier`.
- References → `images[]` as `{ image_url }` or `{ file_id }`; a mask → `mask`, of the mode `alpha`.
- Task: `created` → `createdAt`; `data[]` → image outputs, `b64_json` or `url`, with the media type of `output_format` and the dimensions of `size`, and `revised_prompt` → `revisedPrompt`; `usage` → usage.

**`google.images`**
- `model` in the path; `prompt` → the text part, and references → `inlineData` or `fileData` parts, of the one user content of `contents`; `aspectRatio` → `generationConfig.imageConfig.aspectRatio`; `resolution` → `generationConfig.imageConfig.imageSize` (`"1K"`, `"512"`); `seed` → `generationConfig.seed`; `count` → `generationConfig.candidateCount`.
- `contents` of more than one content, or with more than one text part, such as a conversation that edits an image over several turns, stays whole in the extensions, and the form has no prompt or inputs from it.
- Task: the parts of every candidate → outputs, in the order of the candidates and their parts: image parts as images and text parts as text, each with its candidate's index as `candidate` and its part's other fields, such as `thoughtSignature`, in the output's extensions; parts with `thought: true` are vendor items. Each candidate without its parts stays in the extensions under `candidates`, and the writer puts the parts back into it. The task fails with `content_filter`, the reason as its code, when `promptFeedback.blockReason` is set, or when no candidate holds an image and the first one ends with a reason that blocks images, such as `IMAGE_SAFETY` or `NO_IMAGE`. `usageMetadata` → usage.

**`stability.images`**
- `model` picks the endpoint: `ultra` and `core` go to `generate/{model}`; `sd3` and models whose names begin with `sd3.` go to `generate/sd3`, the latter with the field `model`; any other value that matches `^[a-z0-9-]+(/[a-z0-9-]+)*$`, such as `edit/inpaint` or `control/sketch`, is the path below `/stable-image/`, and a value that doesn't fails with `AI_INVALID`. The request is multipart, with `accept: application/json`.
- `prompt`, `negativePrompt` → `negative_prompt`, `aspectRatio` → `aspect_ratio`, `seed`, `format` → `output_format`. The first reference → the file `image`, a mask → `mask`, of the mode `white`, a style → `style_image`; other files keep their names in the input's extensions, as `part`.
- Task: `{ image, finish_reason, seed }` → one image output, its media type from its bytes, with `seed`, and `finish_reason` in its extensions; `CONTENT_FILTERED` fails as [The form](#the-form) says. An answer of bytes, with the headers `content-type`, `finish-reason`, and `seed`, reads the same way. `{ id }` → `queued`; a poll's `202` with `status: "in-progress"` → `running`.

**`bfl.flux`**
- `model` → the path; `prompt`, `width`, `height`, `aspectRatio` → `aspect_ratio`, `resolution`, `seed`, `format` → `output_format`, `userId` → `user`, `callbackUrl` → `webhook_url`.
- BFL's models are endpoints with schemas of their own: those whose names begin with `flux-3-` have no `seed`, `output_format`, or `webhook_url`, so for them `format` and `callbackUrl` are unmapped and fail, and `seed` drops.
- `enhancePrompt` → `disable_pup`, inverted, for models whose names begin with `flux-2-pro` or `flux-2-max`, and `prompt_upsampling` for the others.
- References → by model: `images` for `flux-3-` models; `image`, with `mask` of the mode `white`, for `flux-pro-1.0-fill` and `flux-pro-1.0-expand`; `image_prompt` for `flux-pro-1.1` models; `input_image`, `input_image_2` to `input_image_8` for the others. Bytes go as base64 without a prefix.
- Task: the start's `id` and `polling_url`, which stays in the extensions for `pollGeneration`; a poll's `status` (`Pending` → `queued`; `Reasoning`, `Generating` → `running`; `Ready` → `succeeded`; `Request Moderated`, `Content Moderated` → `failed` with `content_filter`; `Error`, `Failed`, `No Card Generated` → `failed`; `Task not found` → `failed` with `not_found`), `result.sample` → an image output, `progress` → `progress` when it is between 0 and 1.

**`xai.images`**
- A request with references goes to `/images/edits`. `prompt`, `model`, `count` → `n`, `aspectRatio` → `aspect_ratio`, `resolution`, `quality`, `userId` → `user`; one reference → `image`, several → `images`, each `{ url }` or `{ file_id }`.
- Task: `data[]` → image outputs, `url` or `b64_json`, with `mime_type`. A deferred start and a poll both report `pending`, which reads as `running`; `done` → `succeeded`; `failed` → `failed` with its `error`; `expired` → `failed`, as [The form](#the-form) says. `usage` → usage.

**`ark.images`**
- `prompt`, `model`, references → `image`, a string for one and a list for several; `size` holds `width`×`height` as `"WxH"`, or else `resolution` as a tier (`"2K"`), so with both, `resolution` is unmapped; `format` → `output_format`, `background`, `watermark`, `userId` → `safety_identifier`.
- Task: `created` → `createdAt`; `data[]` → image outputs, `url` or `b64_json`, with `size` → dimensions; an item with an `error` → a vendor item; a top-level `error` without images → `failed`; `usage.output_tokens` and `total_tokens` → usage.

**`google.veo`**
- `model` in the path; the one item of `instances`: `prompt`, a first frame → `image`, a last frame → `lastFrame`, a source → `video`, a mask → `mask`, references → `referenceImages` with `referenceType: "asset"`, styles with `"style"`; media as `{ bytesBase64Encoded, mimeType }`, or `{ gcsUri, mimeType }` for a `gs://` URL. `instances` of more than one item stays whole in the extensions, and the fields of the one instance that the reader doesn't map stay there as a list of one under `instances`, which the writer merges into the instance it writes.
- `parameters`: `count` → `sampleCount`, `duration` → `durationSeconds`, `aspectRatio`, `resolution`, `seed`, `negativePrompt`, `enhancePrompt`, `audio` → `generateAudio`, `operation` → `task` (`edit`, `extend`).
- Task: the start's `name` → `id`; a poll's `done` false → `running`, `done` with `response` → `succeeded`, its `videos[]` as video outputs, `done` with `error` → `failed`. `pollGeneration` posts `{ operationName }` to the model's `:fetchPredictOperation`, the model from the name.

**`runway.videos`**
- The path follows the inputs: a source → `/video_to_video`, frames → `/image_to_video`, otherwise `/text_to_video`; header `x-runway-version: 2024-11-06`.
- `model`, `prompt` → `promptText`, `negativePrompt`, `width`×`height` → `ratio` `"W:H"`, `duration`, `seed`, `audio`, `resolution`, `format` → `outputFormat` (`mp4`, `mov`).
- A first frame alone → `promptImage` as a string; frames → `promptImage` as `[{ uri, position }]`; references → `references`, `referenceVideos`, and `referenceAudio`; a source → `videoUri`.
- Task: `status` (`PENDING`, `THROTTLED` → `queued`; `RUNNING` → `running`; `SUCCEEDED`; `FAILED`; `CANCELLED`), `createdAt`, `progress`, `output[]` → video outputs, `failure` and `failureCode` → the error.

**`kling.videos`**
- The path follows the inputs: none → `/text-to-video/{model}`, frames only → `/image-to-video/{model}`, other inputs → `/omni-video/{model}`.
- `prompt`, as `prompt` or a `prompt` item of `contents`; `settings`: `resolution`, `aspectRatio` → `aspect_ratio`, `duration`, `audio` → `audio` (`native`, `off`); `options`: `callbackUrl` → `callback_url`, `watermark` → `watermark_info.enabled`.
- `contents`: frames → `first_frame` and `last_frame`, references → `refer_image` and `feature_video`, a source → `base_video`, with their `id`s in the inputs' extensions; `middle_frame`, `element`, and `voice` items are vendor items. Bytes go as base64.
- Task: the envelope's `data`, an object for the start and the first item of a list for a poll, and an empty list → `failed` with `not_found`; `status` (`submitted` → `queued`, `processing` → `running`, `succeeded`, `failed`), `create_time` and `update_time` in milliseconds, `outputs[]` → outputs of their types, `message` → the error of a failed task.

**`minimax.videos`**
- `model`, `prompt` → the `text` item of `content`, `resolution`, `duration`, `aspectRatio` → `ratio`, `audio` → `generate_audio`, `watermark` → `aigc_watermark`, `callbackUrl` → `callback_url`.
- Inputs → `content` items of the types `image_url`, `video_url`, and `audio_url` with the roles `first_frame`, `last_frame`, `reference_image`, `reference_video`, and `reference_audio`; an image without a role reads as a first frame.
- Task: the start's `task_id`; a poll's `task`, or the fields themselves with `response_format: "flat"`: `status` (`queued`, `running`, `succeeded`, `failed`, `cancelled`), `created_at`, `updated_at`, `content.url` → a video output with `duration`, `error`, and `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`).

**`luma.generations`**
- `type` follows `output` and the inputs: `video`, `video_edit` with a source, `image`, `image_edit` with a reference; other types, such as `video_reframe`, stay in the extensions.
- `model`, `prompt`, `aspectRatio` → `aspect_ratio`, `resolution` → `video.resolution`, `duration` → `video.duration` (`"5s"`), `userId` → `user_id`; a first frame → `video.start_frame`, a last frame → `video.end_frame`, a source or a reference → `source`; media as `{ url }`, `{ data, media_type }`, or `{ file_id }`.
- Task: `state` (`queued`, `processing` → `running`, `completed` → `succeeded`, `failed`), `created_at`, `output[]` → outputs of their types, `failure_reason` and `failure_code` → the error, `content_moderated` with `content_filter`.

**`ark.videos`**
- `model`, `prompt` → the `text` item of `content`, `resolution`, `aspectRatio` → `ratio`, `duration`, `seed`, `audio` → `generate_audio`, `watermark`, `format` → `output_format`, `callbackUrl` → `callback_url`, `userId` → `safety_identifier`, `operation` → `omni_reference_task_type`.
- Inputs → `content` items: `image_url` with the roles `first_frame`, `last_frame`, and `reference_image`, `video_url` with `reference_video`, `audio_url` with `reference_audio`; an image without a role reads as a first frame; `draft_task` items are vendor items.
- Task: the start's `id`; `status` (`queued`, `running`, `succeeded`, `failed`, `cancelled`, and `expired` → `failed`, as [The form](#the-form) says), `created_at`, `updated_at`, `content.video_url` → a video output with `duration`, `content.last_frame_url` → an image output, `error`, `usage.completion_tokens` and `total_tokens`.

**`alibaba.videos`**
- The protocol of Wan 2.7 and later and of HappyHorse, whose inputs are `input.media`; the fields of the older protocol, such as `img_url` and `parameters.size`, stay in the extensions, so `width` and `height` are unmapped for this API.
- Header `x-dashscope-async: enable`; `model`; `input`: `prompt`, `negativePrompt` → `negative_prompt`; `parameters`: `resolution` (`"720P"`), `aspectRatio` → `ratio`, `duration`, `seed`, `audio`, `enhancePrompt` → `prompt_extend`, `watermark`.
- Inputs → `input.media` items of the types `first_frame`, `last_frame`, `reference_image`, `reference_video`, and `reference_audio`; other types, such as `driving_audio` and `first_clip`, are vendor items.
- Task: `output.task_id` and `output.task_status` (`PENDING` → `queued`, `RUNNING` → `running`, `SUCCEEDED`, `FAILED`, `CANCELED` → `cancelled`, `UNKNOWN` → `failed` with `not_found`), `submit_time` → `createdAt` and `end_time` in UTC+8, `video_url` → a video output with `actual_prompt` → `revisedPrompt`, `code` and `message` → the error.

**`xai.videos`**
- A source goes to `/videos/edits`, or with `operation: "extend"` to `/videos/extensions`. `model`, `prompt`, `duration`, `aspectRatio` → `aspect_ratio`, `resolution`, `audio` → `generate_audio`, `userId` → `user`; a first frame → `image`, a last frame → `last_frame`, references → `reference_images` and `reference_audios`, a source → `video`, each `{ url }` or `{ file_id }`.
- Task: the start's `request_id`; `status` as for `xai.images`, `progress` from 0 to 100, `video` → a video output with `duration`, `usage`, `error`.

- Where several of a vendor's statuses read as one status of the form, such as Runway's `PENDING` and `THROTTLED`, the reader keeps the vendor's own value in the extensions when it isn't the one the writer writes. A writer writes that value when it reads as the task's `status`, and the canonical one otherwise, so that `status` wins over a stale extension.
- A field or a value that a mapping doesn't name stays in the extensions, by the rules of [Reading and writing](261128_012949-ai-api-formats.md#reading-and-writing).

### What fails without a fallback

- Requests fail on:
  - an `output` that the API doesn't generate;
  - `prompt` and `negativePrompt` where the API has no field, and inputs whose type, role, mask mode, or media the API can't take, vendor items of another API, and items of types that the writer doesn't know;
  - `count` above 1, `width`, `height`, `aspectRatio`, `resolution`, `duration`, `format`, and `operation`, where the API has no field, since they decide what the client receives; `count: 1` needs no field;
  - `background: "transparent"`, `watermark: true`, and `audio` where the API has no field; `background` `"auto"` and `"opaque"` and `watermark: false` need none;
  - `callbackUrl`, where the API has none, since a client that waits for its call would wait forever;
  - fields that the API requires and the request lacks.
- Requests drop: `seed`, `quality`, `enhancePrompt`, and `userId` where the API has no field, and extension fields of other APIs.
- Tasks fail on: a status that the API can't express in an answer below 400, such as `queued` for an API that answers at once, or `failed` for one that reports failures only as errors, whose writer is `writeError`; outputs that the API can't hold, such as bytes where it holds only URLs, a type it doesn't return, or more than it returns; an id or a status that the answer requires and the task lacks.
- Tasks drop: text outputs, vendor outputs of another API, `progress`, `revisedPrompt`, `seed`, dimensions, times, and usage where the API has no field, and extension fields of other APIs.

### Errors

- Each API's `readError` reads its error bodies, and `writeError` writes them, with the statuses that the API gives its error types.
- `content_filter`, the type this decision adds, is written as the error of an API's moderation where it has one, such as OpenAI's `moderation_blocked` with 400 and Stability's `content_moderation` with 403, and as its error of an invalid request with 400 otherwise, the three chat APIs included; the chat APIs' readers don't change.

### Normalizations

- Tiers are written in the vendor's case, and read in lowercase; `adaptive` reads as `auto` for MiniMax, Seedance, Wan, and Kling.
- An image without a role, for MiniMax and Seedance, is written with the role `first_frame`.
- OpenAI's multipart edits are written as JSON edits, with bytes as data URLs.
- Gemini's prompt is written before its images, in one user content.
- The endpoint of Runway, Kling, and xAI follows the inputs and `operation`.
- Times are written in the API's own format and unit, from the seconds of the form, rounded to the unit; precision beyond milliseconds is lost.
- Bytes that a vendor sends as base64 without a media type, such as Stability's images, take the type their first bytes show: PNG, JPEG, GIF, or WebP, and `application/octet-stream` otherwise.

### The connector

```ts
export const AiGeneration = connector("ai-generation/v1", {
  start: rpc(GenerationRequestSchema, GenerationTaskSchema),
  get: rpc(GenerationTaskSchema, GenerationTaskSchema),
  cancel: rpc(GenerationTaskSchema, GenerationTaskSchema),
});
```

- `start` answers with the task as the vendor reports it: `succeeded` or `failed` for an API that answers at once, and otherwise `queued` or `running`, with the id to poll.
- `get` takes a task that `start` or `get` answered with, and answers with its state now. Its provider needs only `id`, `model`, and `extensions`, so a caller may send only those, and not the outputs back.
- `cancel` asks the vendor to cancel a task that hasn't ended. Runway's, MiniMax's, and Seedance's cancel deletes the record of a task that has ended, so `cancelGeneration` returns a request only for a task whose `status` is `queued` or `running`, and for MiniMax, Seedance, and Alibaba only for `queued`, which is all they cancel. A provider polls first, sends the cancel only then, and polls again for its answer, which a `404` makes `cancelled`. A provider whose vendor has no cancel, or whose task can no longer be cancelled, fails with `AI_UNMAPPED`, its one item of the kind `field` at the path `cancel`.
- The caller polls, at the pace the vendor asks, such as Runway's 5 s, and within a bound of its own, and gives each call a `timeout` that fits: a vendor that answers at once may take a minute.
- Vendor errors are `aiError(error)`, also for an answer of 400 or above to a poll, such as a `429`, which never reads as a task that failed; a cancelled call aborts the provider's request, as for `ai-chat/v1`.
- The container gains the kinds `generation.request` and `generation.task`.

### What can go wrong

- A vendor reports a status that the reader doesn't know: `status` is absent, the value stays in the extensions, and the caller's bound ends its wait.
- A vendor's outputs are URLs that expire, such as Luma's after an hour: the task holds what the vendor said, and the caller fetches them in time, or polls again where the vendor gives fresh ones.
- A vendor filters outputs: fewer outputs, with the vendor's counts in the extensions; a vendor refuses or filters them all: `failed` with `content_filter`.
- A task ends between the poll and the cancel: for Runway, MiniMax, and Seedance, the vendor deletes its record, and its outputs are lost; the provider's poll first makes the window small, and no API offers a cancel that can't delete.
- A caller hands `get` a task whose extensions point somewhere else: `pollGeneration` and `toRequest` refuse a host that isn't the API's.
- A webhook: `racku/ai` doesn't read webhook payloads, and a `callbackUrl` that maps delivers the target vendor's payload, which for MiniMax first asks for a challenge to be echoed.
- An answer that isn't the structure of the API at all: `AI_INVALID`, with its path.

### Tests

- Fixtures of each API's requests, starts, polls, results, and errors, from first-party documentation, cover every line of [The mappings](#the-mappings).
- A round trip through each API gives the fixture back, through the normalizations above.
- Conversions between APIs of images and of videos give the expected requests, with references, frames, sources, and masks of both modes.
- Every item of [What fails without a fallback](#what-fails-without-a-fallback) reaches the fallback with its default.
- Every vendor status reads as the mappings say, statuses the reader doesn't know leave `status` out, the vendor's own value goes back unchanged, and answers of 400 and above fail as tasks.
- `toRequest`, `fromRequest`, `toResponse`, and `fromResponse` carry JSON, multipart, and bytes both ways, drop credentials, refuse foreign hosts and redirects, and fail beyond `maxBytes`.
- The connector: a provider and a caller in a rack, with a vendor that the test fakes, for a task that answers at once, one that the caller polls to its end, a cancel, a vendor without one, and a vendor error on a poll.

## Evidence

- The APIs were checked on 2026-11-28 against first-party sources: OpenAI's `openai-node` at its commit of 2026-11-26 and `openai-openapi` 2.3.0; Google's documentation on aistudio.google.com and docs.cloud.google.com, and `js-genai` at its commit of 2026-11-25; Stability's API reference; BFL's `openapi.json` and guides; Alibaba Cloud Model Studio's API references, updated in October and November 2026; BytePlus's and Volcengine's ModelArk references and `volcengine-python-sdk`; xAI's REST reference and guides; Runway's `sdk-node` 4.29.0 and API reference; Luma's Agents API reference; Kling's documentation; MiniMax's references and OpenAPI files. Runway, Kling, and Seedance were checked against their documentation only, as were the others for anything their SDKs don't type.
- Unverified, and handled by the rules above: the HTTP error bodies of xAI and of Seedance, which are read with the shape of OpenAI's; BFL's result fields beyond `sample`; whether Gemini's image models honor `candidateCount` and `seed`; whether Kling takes data URLs.
- No live calls were made: no keys were at hand, and calling a vendor is an outward action.

## Alternatives

- **A form for images and one for videos**: they share nearly every field, and Luma's and xAI's APIs, and Runway's, serve both.
- **Writers that return bodies**: the model in the path, multipart bodies, protocol headers, and BFL's polling URL would each need a side channel.
- **A task form only for APIs that run tasks**: a caller would handle two shapes; a result that comes at once is a task that has succeeded.
- **Error answers read as failed tasks**: a `429` on a poll would end a task that is still running.
- **`status` required, with unknown values as `failed`**: a vendor that adds a status, as BFL added `Reasoning` in 2026, would fail tasks that go on to succeed.
- **Sizes converted between vendors**, such as an aspect ratio and a tier into OpenAI's `size`: each vendor accepts its own set of sizes, which change by model; a fallback that knows the models converts them instead.
- **Dimensions that drop by default**: a client that asked for a wide video would receive a square one.
- **More APIs now**: OpenAI's Videos API and Veo on the Gemini API are retired. Gemini's Interactions API, which Google's documentation now shows first, serves images and Gemini Omni's videos with a shape of its own, steps and interactions, and can follow in a decision of its own, as can Alibaba's image APIs, with their three protocols on one host, Kling's and MiniMax's images and their older designs, Luma's Dream Machine API, Ideogram, Recraft, Amazon's Nova models, Vidu, and Pika. Meanwhile their fields travel as extensions of the APIs above where they share an endpoint.
- **A connector member that waits for the end**: a provider would hold a call open for minutes; with `get`, each call is short, and the caller owns the wait.
- **A cancel that deletes too**: it would lose the outputs of a task that ended a moment before.

## Impact

- `racku/ai` gains the generation form, its modules, the HTTP helpers, `ai-generation/v1`, two kinds of the container, and the error type `content_filter`.
- The reference lists the mappings of each API, and the guide shows a provider that polls a vendor and a fallback that turns an aspect ratio into OpenAI's sizes.
- Each module needs updates as its vendor changes; until then, what it doesn't map travels in the extensions.

## Confirmation

- The Agent accepted this decision on 2026-11-28 under the user's authorization of that day, "You can make the decisions yourself; just keep proper records.", which covers this piece of work only.
- Before accepting, the Agent referred its hard choices to the review model the user designates, Fable. Fable kept the HTTP descriptions, the one form with roles and `operation`, tasks for every answer with an optional `status`, the defaults, ids that writers don't make up, the times, the connector, and the vendor set, and asked for changes that the decision makes:
  - hosts that absolute paths may name, checked by `toRequest` and `pollGeneration`, encoded paths, a pattern for Stability's endpoints, headers that `fromRequest` drops, and redirects refused;
  - bounds and parsing rules for the helpers that read bodies;
  - error answers that are never tasks, so that a `429` on a poll can't end a task;
  - a cancel only for tasks that haven't ended, and for three vendors only queued ones, since their cancel deletes ended tasks;
  - filtered results as `content_filter` failures, and `expired` as `timeout`;
  - `pending` as `running` for xAI, the precedence of `status` over the vendor's own value, rounding of times, and Kling's empty list;
  - every candidate of Gemini's answer in the outputs;
  - `maskMode`, since OpenAI's masks and Stability's and BFL's mark the area to change in opposite ways;
  - dimensions given both or neither, Ark's one field for size, BFL's models without some fields, and Alibaba's older protocol left out;
  - the ground for ids that writers don't make up, `watermark: true` failing, what each API writes for `content_filter`, and the APIs left out with their reasons.

## Implementation

- The form and its schemas are in `src/ai/generation/form.ts`; the helpers the modules share, in `src/ai/generation/shared.ts`; the functions and the registry of modules, in `src/ai/generation/index.ts`; and the modules in `src/ai/generation/`: `openai-images.ts`, `google-images.ts`, `stability.ts`, `bfl.ts`, `xai.ts` for both of xAI's APIs, `ark.ts` for Seedream and Seedance, `google-veo.ts`, `runway.ts`, `kling.ts`, `minimax.ts`, `luma.ts`, and `alibaba.ts`. The HTTP descriptions and their helpers are in `src/ai/http.ts`; `fromRequest` takes its prefix as an option, beside `maxBytes`.
- `ai-generation/v1` is `AiGeneration` in `src/ai/connectors.ts`; the container's kinds are in `src/ai/container.ts`.
- Writing each API's fixtures back showed normalizations that [Normalizations](#normalizations) doesn't name, which the tests apply and the reference lists. The Agent records them here, on 2026-11-28, before this decision's first commit, under the authorization of [Confirmation](#confirmation):
  - OpenAI's answers are written with `output_format` and `size` from their outputs.
  - Stability's multipart parts are written in one order: files in the order of the inputs, then `model`, `prompt`, `negative_prompt`, `aspect_ratio`, `seed`, `output_format`, and the other fields in the order they came; an answer of bytes is written as JSON, with `finish_reason` `SUCCESS` when its header was missing.
  - BFL's one image given as a string in `images` is written as a list, data URLs in its image fields as plain base64, and its polls always with `result`, `progress`, `details`, and `preview`, `null` when empty.
  - One reference in a list is written as one value: xAI's `images: [x]` as `image: x`, and Seedream's `image: [x]` as a string; xAI's bytes are written with a `mime_type`, Seedance's and Kling's text items first, and xAI's video outputs with `respect_moderation: true`.
  - Runway's first frame given alone as `[{ uri, position: "first" }]` is written as a string, and its reference videos and audio with their `type`.
  - Kling's data URLs are written as plain base64, its output durations in their shortest form, its sounds as `mp3_url`, and its envelopes with a `request_id` of the writer's own and the `message` `SUCCEED` where they lack them.
  - Gemini's parts in snake case, `inline_data` and `file_data`, read as references and are written in camel case; `contents` given as one object is written as a list of one; and a poll of Veo without `done` but with other fields is written with `done: false`.
  - MiniMax's prompt is written first in `content`; Luma's request without `type` reads as an image and is written with `type: "image"`, its Generation always with `output`, `failure_reason`, and `failure_code`, and with a `created_at` of the writer's own where the task lacks one; and Alibaba's request is written with `x-dashscope-ossresourceresolve: enable` when its body holds an `oss://` URL.
- Facts of the vendors that the mappings don't name, settled in the modules:
  - BFL's polls don't repeat `polling_url`, nor xAI's video polls the task's id: `sendGenerationPoll` keeps them from the task that it polled, and a caller of `pollGeneration` keeps them from the start's task, as the reference says. Since [the mappings after the vendor check](261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs), a BFL task without a `polling_url` has no poll.
  - Runway's `ratio` reads as dimensions only for `"W:H"` with both sides of at least 100 pixels; its other values, such as `16:9` and `auto_720p`, stay in the extensions. Its reference images without a position, its middle frames, and the `keyframes` of `aleph2` are vendor items, and so was the `promptVideo` of its partner models, which reads as a source since [the mappings after the vendor check](261205_223626-ai-mappings-after-the-vendor-check.md#runway); `runway://` URIs are files of `runway`. Its failure codes `SAFETY.*` and `INPUT_PREPROCESSING.SAFETY.*` read as `content_filter`.
  - xAI's `done` with `respect_moderation: false` reads as `failed` with `content_filter`; Seedance's `asset://` URIs are files of `ark`, its `reference_video` items in edit and extend tasks read as sources, and Ark's codes `*SensitiveContentDetected*` as `content_filter`.
  - Gemini's thought parts are written into the candidate of the next output, so a candidate of thoughts alone is written into its neighbor. `content_filter` from another API is written as Gemini's `promptFeedback.blockReason` and as Veo's `raiMediaFilteredCount`.
  - MiniMax's flat polls keep `response_format: "flat"` in the extensions, and its codes 1026, 1027, and 1040 read as `content_filter`; Alibaba's `DataInspectionFailed`, `IPInfringementSuspect`, and `CustomRoleBlocked` read as `content_filter`, and `Arrearage` as `billing`; Luma's `aspectRatio: "auto"` is written by leaving `aspect_ratio` out.
- Two departures of the modules from this decision, which a check against the vendors' documentation found on 2026-12-05, fixed on that day:
  - xAI answers a poll of a video that hasn't ended with `202`, with or without a body, as its SDK says. One without a body failed with `AI_INVALID`, where [APIs and functions](#apis-and-functions) reads every answer below 400 as a task; it reads as `running`, since xAI's SDK reads it as `pending`.
  - Since [the decision on Kling's audio, xAI's videos, and edits](261206_070557-ai-audio-by-model-and-wan-edits.md), xAI's videos map no `audio`, Wan's `video` item reads with `operation: "edit"`, and Wan's and Kling's edits of a source need no field for their operation.
  - The Gemini API's finish reasons `ESCALATION` and `PUP_LIMITED_DISABLED`, and Vertex's `MODEL_ARMOR`, which their discovery documents of 2026-12-04 and 2026-12-01 list, block images too: a first candidate without an image that ends with one read as a task that succeeded without outputs, and fails with `content_filter` now.
- Left for later, since the decision's rules decide otherwise: Luma's `image_ref` and `output_format` for images, and the `seed` and `output_format` that `flux-3-image-klein` takes, which stayed in the extensions until [the mappings after the vendor check](261205_223626-ai-mappings-after-the-vendor-check.md) mapped them; Stability's models `sd3-large`, `sd3-large-turbo`, and `sd3-medium`, whose names don't begin with `sd3.`, go to the path of their name; Kling's image-to-video with `element` or `voice` items goes to `/omni-video/`.
- Every vendor value that a lookup table maps goes through tables without a prototype, `table()` of `src/ai/common.ts`, and `writeError` validates the error form first, so that a vendor's value such as `"constructor"` maps to nothing.
- **What the writers ask about, since 2026-12-28.** With [the repair of their fallbacks](261128_012949-ai-api-formats.md#implementation), they also ask about what they had left out in silence. By [Equivalents and fallbacks](261128_012949-ai-api-formats.md#equivalents-and-fallbacks), what only describes drops: an id, a model, a time, or an error that an answer has no field for; what it doesn't say of an output or an error; the `maskMode` of a mask for Veo; and `running` in an answer to a start that gives no status, which reads as `queued` until the next poll. Runway's fails on `running`, as before. What an API can't take fails, as [What fails without a fallback](#what-fails-without-a-fallback) has it: a second mask for OpenAI's images, which had taken the place of the first one, and an input whose field another one holds, where one of the two was lost: a vendor input of the API's own keeps its fields, wherever it stands among the others, and another input for one of them goes elsewhere, such as into BFL's next `input_image_<n>`, or is asked about. BFL's `mode` and Luma's `type` follow such vendor inputs too. The same goes for the outputs of the six APIs that answer with them in fields, Stability, BFL, MiniMax, Seedance, Wan, and xAI's videos, where a later output had taken the place of an earlier one. A vendor item's fields also replace those that the request or the task sets itself, since [a writer writes such an item back as it is](261128_012949-ai-api-formats.md#the-intermediate-forms), which four writers of tasks hadn't done. A vendor output of the API's own that an answer has no place for fails, which some answers had dropped. `ItemFields` in `src/ai/generation/shared.ts` holds this for the nine APIs that take inputs in fields, and for those six.
