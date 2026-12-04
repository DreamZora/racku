/**
 * `aiDevice()`, which mounts the AI device of `racku/ai` in a manifest, as `httpPanel()` mounts
 * the standard panel.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md#the-ai-device
 */
import { type SlotSpec, slot } from "../manifest.ts";

/** Options of {@link aiDevice}. */
export interface AiDeviceOptions {
  /** The device's name, for a rack with several: its model, `ai`, by default. */
  name?: string;
}

/**
 * Mounts the AI device: a provider of `ai-chat/v1` as `chat`, `ai-generation/v1` as
 * `generation`, and `ai-decision/v1` as `decision`, which takes each call's vendor setting with
 * its request, and holds no setting, no key, and no state. It has no configuration.
 *
 * @param options The device's name.
 * @returns The mount description, for a slot of a manifest.
 * @throws RackError `RACK_MANIFEST` for a name that isn't a device's name.
 */
export function aiDevice(options: AiDeviceOptions = {}): SlotSpec {
  return slot(new URL("./device.ts", import.meta.url), { name: options.name });
}
