/**
 * A program for the tests of chassis process groups, on Linux and macOS, which a test starts
 * detached, so that it leads a process group of its own, or not. Its argument says what it does:
 * - `leads`: prints whether it leads its own group, by `leadsOwnGroup()`, and exits;
 * - `sleep`: starts `sleep 60` in its group, prints the id of that process, and waits;
 * - `sleep-detached`: starts `sleep 60` detached, in a session and a group of its own, prints its
 *   id, and waits.
 *
 * It isn't a device. It lives a minute at most.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 */
import { leadsOwnGroup } from "../../src/chassis/group.ts";

const mode = process.argv[2];
setTimeout(() => process.exit(70), 60_000);
if (mode === "leads") {
  console.log(JSON.stringify(leadsOwnGroup()));
  process.exit(0);
}
const sleeper = Bun.spawn(["sleep", "60"], {
  stdio: ["ignore", "ignore", "inherit"],
  detached: mode === "sleep-detached",
});
console.log(JSON.stringify(sleeper.pid));
