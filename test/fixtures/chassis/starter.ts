/**
 * A program for the test of a chassis host that doesn't lead its process group, on Linux and
 * macOS, which the test starts detached, so that it leads a process group of its own. It starts
 * `sleep 60` in its group, and racku's host without `detached`, so in its group too, with an IPC
 * channel, advanced serialization, and the channel's token in its environment, as a bridge starts
 * its child but for `detached`. It writes a line of JSON with the ids of both, then once the host's
 * channel has closed, a line that says so, and once the host has exited, a line with its exit code
 * and what it wrote on standard error, and runs on, a minute at most.
 *
 * It isn't a device.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#tests
 */
import { childEnvironment } from "../../../src/chassis/child.ts";
import { chassisStart } from "../../../src/chassis/entries.ts";
import { newToken } from "../../../src/chassis/wire.ts";

setTimeout(() => process.exit(0), 60_000);

const sleeper = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "inherit"] });
const host = Bun.spawn(chassisStart().argv, {
  env: childEnvironment(process.env, newToken()),
  stdio: ["ignore", "inherit", "pipe"],
  ipc: () => {},
  serialization: "advanced",
  onDisconnect: () => console.log(JSON.stringify({ disconnected: true })),
});
console.log(JSON.stringify({ host: host.pid, sleeper: sleeper.pid }));
const stderr = await new Response(host.stderr).text();
console.log(JSON.stringify({ code: await host.exited, stderr: stderr.trim() }));
