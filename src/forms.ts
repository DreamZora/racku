/**
 * The forms that go with the code of a rack's devices, by which code that a manifest or a plug puts
 * in a child process stays out of the rack's process, whichever operation starts it, until one of
 * them gives its device that code otherwise.
 *
 * @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#which-form-a-new-instance-starts-in
 */

import type { Form } from "./instance.ts";

/** The most paths of files that the rack keeps as ones for a child process: the last ones. */
export const PATHS_KEPT = 2_000;

/** A file, by the path that names it, and by its real path: a link can lead elsewhere later. */
export type FilePaths = readonly [named: string, real: string];

/** What the manifest, or the spec of a plug, last gave a device. */
interface Declared {
  form: Form;
  /** The device's file; `undefined` when the manifest gives it none. */
  file: FilePaths | undefined;
}

/** The form of each firmware at each device, and the files that were given a child process. */
export class CodeForms {
  /** By the device's name, then by the firmware's hash. */
  readonly #firmware = new Map<string, Map<string, Form>>();
  /** The files' paths, of both kinds, in the order in which they were last given one. */
  readonly #paths = new Set<string>();

  /**
   * Records the form that the manifest, or the spec of a plug, gives a device with its code.
   *
   * @param hash The firmware built from the file, if it built.
   */
  give(device: string, form: Form, file: FilePaths, hash?: string): void {
    if (form === "chassis") {
      for (const path of file) {
        // Added anew, so that the path is the set's last, and the first is the one to go.
        this.#paths.delete(path);
        this.#paths.add(path);
        if (this.#paths.size > PATHS_KEPT) {
          this.#paths.delete(this.#paths.values().next().value as string);
        }
      }
    }
    if (hash === undefined) return;
    const forms = this.#firmware.get(device) ?? new Map<string, Form>();
    this.#firmware.set(device, forms.set(hash, form));
  }

  /**
   * The form in which a device's firmware starts when the manifest or an operator asks for it: a
   * child process when that is what the device has now, and otherwise the form that the firmware
   * was given with the device. Firmware that was given none takes the device's when it is just
   * built from the device's file, and otherwise a child process when its file was ever given one.
   *
   * What starts in a child process so counts as given one from then on, with its file, unless the
   * device was given it with the rack's.
   *
   * @param built Whether the firmware is just built from its file, and not one of the history.
   */
  choose(device: string, declared: Declared, file: FilePaths, hash: string, built: boolean): Form {
    const known = this.#firmware.get(device)?.get(hash);
    const own = built && file.some((path, kind) => path === declared.file?.[kind]);
    const given = known ?? (own ? declared.form : undefined);
    const wasGivenOne = given === undefined && file.some((path) => this.#paths.has(path));
    const form = wasGivenOne || given === "chassis" ? "chassis" : declared.form;
    if (form === "chassis" ? given !== "sled" : own && known === undefined) {
      this.give(device, form, file, hash);
    }
    return form;
  }

  /**
   * Forgets the devices that are neither in the rack nor in its history, and the firmware that the
   * rack no longer holds.
   *
   * @param held Whether the rack or its history has a device of that name.
   * @param firmware The hashes of the firmware that the rack still holds.
   * @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#failure-modes-and-observation
   */
  keep(held: (device: string) => boolean, firmware: ReadonlySet<string>): void {
    for (const [device, forms] of this.#firmware) {
      if (!held(device)) this.#firmware.delete(device);
      for (const hash of forms.keys()) if (!firmware.has(hash)) forms.delete(hash);
    }
  }
}
