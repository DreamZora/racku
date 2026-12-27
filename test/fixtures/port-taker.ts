/**
 * A program that wants a port which a rack's device has, as a program of another user could:
 * `bun port-taker.ts <hostname> <port>` tries to listen there, again and again, until it does.
 *
 * It prints `trying` when it starts, and `taken` once it listens. Then it answers every request
 * with "the other program". It ends when its standard input does.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#tests
 */
const [hostname, port] = process.argv.slice(2) as [string, string];

/** One try to listen alone. */
function take(): boolean {
  try {
    Bun.serve({
      hostname,
      port: Number(port),
      reusePort: false,
      fetch: () => new Response("the other program"),
    });
    return true;
  } catch {
    // The rack's listener has the port.
    return false;
  }
}

void (async () => {
  for await (const _ of Bun.stdin.stream()) {
    // Only the end counts.
  }
  process.exit(0);
})();
console.log("trying");
for (let tries = 0; !take(); ) {
  // The gap can be shorter than a turn of the event loop, which only has to see the input end.
  if (++tries % 1_000 === 0) await Bun.sleep(0);
}
console.log("taken");
