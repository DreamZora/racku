# Decision: Kling's audio by endpoint and model, xAI's videos without an audio field, and edits of a source at Wan and Kling

Status: accepted

## Background

- Implementing [the mappings after the vendor check](261205_223626-ai-mappings-after-the-vendor-check.md) found three mappings that depart from the vendors' documentation, which its [Implementation](261205_223626-ai-mappings-after-the-vendor-check.md#implementation) records as left, since no section of it decides them:
  - Kling: `audio: true` is written as `settings.audio: "native"` for every model, while Kling's pages list the values of `settings.audio` by model and endpoint, and some list no `native`, or no `settings.audio` at all. The vendor check decided `audio: false` only, by model.
  - xAI: `audio` is written as `generate_audio` on `/videos/generations`, as the research of [Generation formats](261128_063814-ai-generation-formats.md#the-mappings) mapped it, but neither xAI's reference nor its SDK lists `generate_audio` for any of its video endpoints.
  - Wan: an edit converted from another API carries `operation: "edit"`, which has no field at Wan, and fails there, though Alibaba's `wan2.7-videoedit` edits the video of its `video` item, which Wan's module writes from a source since the vendor check.
- Reading Wan's edits as edits, which a conversion of them needs, would make them fail at Kling, whose module maps no `operation`, though Kling's pages call `base_video` the video to be edited.
- Each departure either sends a request that the vendor's documentation refuses, which comes back as `AI_VENDOR` after a call, or refuses a request that the vendor takes, against [Design goals and principles](261117_062916-design-principles.md): validate data at every boundary, and fail fast and explicitly.

## Decision

### Kling's audio

- `settings.audio` follows the table below, by the endpoint that the inputs choose and the model in the path: `audio: true` → `native`, and `audio: false` → `off`, where the table lists that value for the endpoint and the model. Where it lists other values, or none, the value is unmapped, and fails.

| Endpoints | Models | Values of `settings.audio` |
|---|---|---|
| `text-to-video`, `image-to-video` | `kling-2.6`, `kling-3.0` | `native`, `off` |
| `text-to-video`, `image-to-video` | `kling-4.0`, `kling-4.0-flash`, `kling-3.0-turbo`, `kling-2.5-turbo` | none |
| `omni-video` | `kling-3.0-omni` | `native`, `original`, `off` |
| `omni-video` | `kling-o1` | `original`, `off` |
| `omni-video` | `kling-4.0`, `kling-4.0-flash` | `native`, `original` |

- An endpoint and a model that the table lacks are written as before this decision: `audio: true` → `native`, and `audio: false` fails, as the vendor check has it for the models whose documentation doesn't list `off`.
- The table is an implementation fact: it follows Kling's pages as the code does, without a new decision.
- This makes the rule of [Kling](261205_223626-ai-mappings-after-the-vendor-check.md#kling) in the vendor check for `audio: false` follow the endpoint as well as the model: the endpoints and models that take `off` are the table's.
- The reader reads `native` and `off` as `audio` only where the writer writes that value for the endpoint and the model of the request's path. Elsewhere the value stays in the request's extensions, from which it goes back as it came, and so does `original`, which keeps the sound of an input video and has no equivalent in the form.

### Kling's edits

- `operation: "edit"` needs no field when the written `contents` hold an item of the type `base_video`, from an input, a vendor item of Kling's, or a fallback's raw value, since Kling's pages of 4.0, 4.0 Flash, and 3.0 Omni call `base_video` the video to be edited.
- `extend`, and `edit` without such an item, have no field, and fail, as before. Kling's reader still reads `base_video` as a source without an operation.

### xAI

- `xai.videos` has no field for `audio` on any of its endpoints, so `audio` is unmapped there, and fails, as [What fails without a fallback](261128_063814-ai-generation-formats.md#what-fails-without-a-fallback) has it for an API without the field. `generate_audio` in a request's body stays in its extensions, from which it goes back as it came.
- This replaces the mapping of `generate_audio` to `audio` for xAI's videos in [the mappings](261128_063814-ai-generation-formats.md#the-mappings).

### Wan

- A Wan request is an edit when its written `input.media` holds an item of the type `video`, from an input, a vendor item of Wan's, or a fallback's raw value: `wan2.7-videoedit` edits that video, its one `video` item.
- `operation: "edit"` needs no field for an edit. `extend`, and `edit` for a request that isn't an edit, have no field, and fail, as before.
- The reader reads an edit, by the same test, with `operation: "edit"`, so that a conversion to another API edits its source too. This adds Wan's `video` item to the places where readers set `operation`, which [The form](261128_063814-ai-generation-formats.md#the-form) lists.
- An edit has no field for `audio`, which the page of `wan2.7-videoedit` doesn't list, so `audio` fails there, and the reader keeps an edit's `parameters.audio` in its extensions. `parameters.audio_setting`, `auto` or `origin`, which the form doesn't hold, stays in the extensions too.

### Tests

- Each change has a test that names the page it follows, through the readers, the writers, and conversions from another API.
- The tests pin, among the rest: Kling's table read at the endpoint that the path gets, also where Kling's vendor items choose it, such as an `element` for `omni-video` and a middle frame alone for `image-to-video`; `kling-4.0`, whose `native` passes at `omni-video` and fails at `text-to-video`; xAI's `generate_audio`, which goes back as it came on its three endpoints, and a fallback that drops `audio` and writes no field; and Wan's edits whose `video` is a vendor item, which read as edits and go back as they came.
- Tests that pin the mappings that this decision replaces change with it, as [When a test may change](261118_011457-changing-tests.md) allows once a decision that covers the change is accepted.

## Evidence

- Read by the Agent on 2026-12-06:
  - Kling's pages that its `https://kling.ai/document-api/llms.txt` lists, for 2.6, 3.0 and 3.0 Omni, 3.0 Turbo, 2.5 Turbo, 4.0, 4.0 Flash, and O1: the paths of their request examples, such as `/text-to-video/kling-3.0` on the pages of 3.0 Omni and `/omni-video/kling-4.0-flash`, and the row `settings.audio` with its values; the pages of 3.0 Turbo, 2.5 Turbo, and the text and image to video of 4.0 and 4.0 Flash have no row `settings.audio`. The pages of 4.0 and 4.0 Flash: "base_video is a video to be edited"; the page of 3.0 Omni: "When base video is used as a video to be edited".
  - Conditions that Kling's pages state beside their values: 3.0 Omni's omni video takes no `native` with a `base_video` or a `feature_video`, and 2.6's image to video takes `native` only at 1080p and without a last frame, and no `off` with a voice.
  - xAI's reference of its videos, `https://docs.grok.com/developers/rest-api-reference/inference/videos.md`: the fields of its generations, edits, and extensions, none of them `generate_audio`, and nothing about sound in its outputs; and its SDK, `@grok/sdk` 0.2.13, whose `GenerateVideoRequest`, `EditVideoRequest`, and `ExtendVideoRequest` have no field of audio.
  - Alibaba's reference of Wan2.7-Video Editing: the model `wan2.7-videoedit`, on the path `video-synthesis` of Wan's other videos; "`video`: Required. The video to be edited." and "There must be exactly one video." in `input.media`; its `parameters`, which list `resolution`, `ratio`, `duration`, `audio_setting`, `prompt_extend`, `watermark`, and `seed`, and no `audio`.
  - Runway's `https://docs.dev.runwayml.com/openapi.json`, version `2024-11-06`: the source of `aleph2`, `klingO3`, `gemini_omni_flash`, and `kling_4` is "the input video to edit", that of `hailuo3` and `seedance2` "a reference for the output video", and `gemini_omni_flash_1.1`, `gemini_omni_flash_1.2`, `seedance2_5`, and `seedance2_5_flash` take a `mode`, `reference` by default, `extend`, or `edit`.
- From the research of [Generation formats](261128_063814-ai-generation-formats.md) and Wan's fixtures: Wan's other models take `first_frame`, `last_frame`, the `reference_` items, `driving_audio`, and `first_clip`, none of them `video`.
- An independent review agent ran conversions on the code before this decision: a Wan edit read with `operation: "edit"` failed at Kling's and Runway's writers, which map no `operation`, and reached BFL's `flux-3-video` as `v2v`, which continues its video.

## Alternatives

- **Kling: fail every endpoint and model that the table lacks**: `audio: true`, which works for them today, would fail for every model that racku doesn't know yet, though Kling may take it.
- **Kling: write `off` for the endpoints and models that the table lacks, as before the vendor check**: the vendor check's rule for `off` would loosen, and a model that ignores a value it doesn't list would return a video with sound and no error; the newest models, 4.0 and 4.0 Flash, list `off` on none of their endpoints.
- **Kling: keep `native` for every model**: a request that Kling's pages refuse goes out, and comes back as `AI_VENDOR`.
- **Kling: a table by model only, as the vendor check had it for `off`**: `kling-4.0` takes `native` at `omni-video` and no `settings.audio` at `text-to-video`, so the model alone doesn't say what a request takes.
- **xAI: let `audio: true` need no field, as if xAI's videos always had sound**: neither xAI's reference nor its SDK says that they do.
- **xAI: drop `audio` where it has no field**: a caller who asks for a silent video would get whatever xAI makes without knowing; a failure tells the caller, and a fallback can still drop it.
- **Wan: keep `edit` unmapped**: every edit converted from another API fails at Wan unless a fallback drops its operation, though its source makes it an edit.
- **Wan: read a `video` item without an operation**: a Wan edit converted to BFL's `flux-3-video` continues its video instead of editing it, since a source there extends, and reaches Runway's models that read their video as a reference, or by a `mode` that is `reference` by default.
- **`edit` with a source at Runway too**: Runway's models use their source as the video to edit, as a reference, or by a `mode`, so its `operation` needs a table by model, which is left for a decision of its own.

## Impact

- Kling's requests whose `audio` the page of their endpoint and model doesn't list fail with `AI_UNMAPPED` before the call. The conditions that the pages state beside their values, which the table doesn't hold, are left to Kling.
- Edits converted to Kling from another API, with `operation: "edit"` and a source, reach Kling's `omni-video`, where they failed at `operation`.
- xAI's video requests with `audio` fail, unless a fallback drops it. Bodies with `generate_audio` go back as they came on xAI's three endpoints, where an edit's and an extension's failed on the way back.
- Edits converted to Wan from another API reach Wan. Wan's edits read as edits: they reach Seedance with `omni_reference_task_type: "edit"` and Kling as edits, and they fail at BFL's `flux-3-video`, which extends a source, and at Runway, which maps no `operation`, unless a fallback drops it; before, they reached both without their operation, as an extension and as a video that several of Runway's models take as a reference. Wan's edits with `audio` fail.
- The reference's sections of Kling, xAI's videos, and Wan, and its shared sections, `docs/reference/ai.md`, change with the code.
- Left as they are: Runway's `mode`, and the role of its source by model; xAI's `last_frame`, which its reference names only where it describes `keyframes`, and which its SDK doesn't type; and Kling's `original`.

## Confirmation

- The Agent accepted this decision on 2026-12-06 under the user's authorization of that day, "将你说的几个没改的问题添加决策说明后改掉，然后提交再合并到main上推送" ("add decisions for the problems that you said were left unchanged and fix them, then commit, merge into main, and push"), which covers this piece of work only.
- The review model that the user designates, Fable, wasn't reachable: two attempts failed with "There's an issue with the selected model (claude-fable-5-2)". At the user's choice, an independent review agent on Opus reviewed the draft instead. It kept xAI's change as drafted, checked the table against Kling's pages, and asked for changes that the decision makes:
  - the endpoints and models that the table lacks written as before this decision, with `false` failing, in place of as before the vendor check;
  - Kling's reader reading only what its writer writes back for the path, and an Impact that doesn't claim the conditions of Kling's pages;
  - Wan's edits told by an item of the type `video` in the written body, for the reader and the writer alike, and Wan's `audio` failing for them, which the page of the edit model settles;
  - `edit` needing no field at Kling with a `base_video`, so that Wan's edits, read as edits, still convert to Kling, and the effect on Runway and BFL recorded;
  - the tests that the [Tests](#tests) section lists.

## Implementation

- Kling, in `src/ai/generation/kling.ts`:
  - `SOUNDS_BY_ENDPOINT` is the table, from Kling's pages as the Agent read them on 2026-12-06, and `takesSound()`, which the reader and the writer share, applies it, with `native` and no `off` for an endpoint and a model that it lacks.
  - `ENDPOINTS` names each endpoint, `pathOf()` gives the endpoint and the model of a request's path, and `endpointOf()` the endpoint that a body's `contents` choose. The writer reads the table at that endpoint before it merges the request's extensions, so an extension that adds `contents` may change the path without changing the endpoint that the audio was checked at.
  - `editsBase()` tells an edit by an item of the type `base_video` in the written `contents`.
- xAI, in `src/ai/generation/xai.ts`: `VIDEO_FIELDS` holds no `audio`, and the reader leaves `generate_audio` in the extensions.
- Wan, in `src/ai/generation/alibaba.ts`: `isEdit()` tells an edit by an item of the type `video` in `input.media`, for the reader and the writer, and `EDIT_MAPPED` holds the fields that an edit maps, without `audio`.
- Tests:
  - `test/ai-generation-runway-kling.test.ts`: every row of the table, both values, and pairs that the table lacks; the endpoint that Kling's own items choose; values that the writer wouldn't write back, which go back as they came; and edits of a `base_video`, of Kling's own too, beside an extension and an edit without one.
  - `test/ai-generation-xai-ark.test.ts`: `audio` on the three endpoints, with a fallback that drops it, and `generate_audio` on each, which goes back as it came.
  - `test/ai-generation-minimax-luma-alibaba.test.ts`: Wan's edits, a `video` as a vendor item among them, their `audio`, an extension, and an edit without a `video`; and a Wan edit converted to Kling, Seedance, BFL's `flux-3-video`, and Runway.
  - Tests that pinned the mappings that this decision replaces changed with them: Kling's `off` read at `kling-4.0`'s text to video, which stays in the extensions now, and the test of `audio: false` by model, which the table's tests replace; xAI's `generate_audio`, which `xaiVideoFrames` keeps in its extensions, and a conversion from Seedance, whose `audio` a fallback drops now; and the conversion from Luma to Wan, which needs no fallback for its operation now.
