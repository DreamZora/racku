// Runs the rack. `rack start` can't set the two options that this app needs, so it runs from here.
// Change a device's file, then run `bunx rack ctl reload` in this folder.
import { start } from "racku";
import manifest from "./rack.ts";

const running = await start(manifest, {
  baseDir: import.meta.dir,
  control: true,
  // A bad image may crash the library right after its file changed. That says nothing against the new
  // file, so the rack must not fall back to the old one.
  probation: 0,
  // A library that never returns is ended within 4 s, so that even three such images in a row are
  // answered within 15 s.
  watchdog: 3_000,
  // The watchdog stops watching an instance that a change stops. This ends one that is stuck then,
  // before the call that it blocks, and those that wait for the new instance, time out.
  hookTimeout: 2_000,
});

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) process.exit(1);
    stopping = true;
    void running.stop().then(() => process.exit(0));
  });
}
