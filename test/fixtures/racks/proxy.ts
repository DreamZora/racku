/**
 * A TCP proxy in front of a switch, with which a test does to a connection what a network can: break
 * it, lose what goes over it, or hold that up.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
import { type AddressInfo, connect, createServer, type Socket } from "node:net";

/** A proxy that passes on all that comes, until the test has it do something else. */
export interface Proxy extends AsyncDisposable {
  /** Its address, for the `url` of an uplink. */
  readonly url: string;
  /** Breaks its connections. New ones get through. */
  cut(): void;
  /** Loses all that comes from now on, and ends nothing, as behind a cable that was pulled. */
  stall(): void;
  /** Lets new connections through again. Those that it has stalled stay so. */
  mend(): void;
  /** Has new connections go to another switch on loopback. */
  turnTo(url: string): void;
  /**
   * Reads nothing more of what the switches send, or the uplinks, until {@link Proxy.release}. So
   * that waits at their end, but for what the system takes: some megabytes, or up to 38 MB with the
   * limits of a new Linux. What the other side sends goes on.
   */
  hold(side?: "switches" | "uplinks"): void;
  /** Reads on, also where a {@link Proxy.pass} hasn't got all its bytes yet, which then resolves. */
  release(): void;
  /**
   * Reads on until at least so many more bytes of the held side have come, and then holds it again.
   * Resolves once it does.
   */
  pass(bytes: number): Promise<void>;
  /** Breaks its connections, and stops listening. */
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * Starts a proxy to a switch on loopback. End it with `await using`.
 *
 * @param url The address of the switch, of which the proxy's own has all but the port.
 */
export async function proxyTo(url: string): Promise<Proxy> {
  const portOf = (address: string) => Number(new URL(address).port);
  let port = portOf(url);
  const uplinks = new Set<Socket>();
  const switches = new Set<Socket>();
  let stalled = false;
  /** The sockets of which it loses what comes. */
  const lost = new WeakSet<Socket>();
  /** The side of which it reads nothing, and the bytes that it still reads until it does so again. */
  let held: Set<Socket> | undefined;
  let passing: { from: Set<Socket>; bytes: number; done: () => void } | undefined;

  const hold = (side: Set<Socket>) => {
    held = side;
    for (const socket of side) socket.pause();
  };
  const release = () => {
    const side = held ?? [];
    held = undefined;
    for (const socket of side) socket.resume();
  };
  const connectThrough = (from: Socket, to: Socket, all: Set<Socket>) => {
    const readOn = () => {
      if (held !== all) from.resume();
    };
    all.add(from);
    if (stalled) lost.add(from);
    from.on("data", (chunk) => {
      if (passing?.from === all) {
        passing.bytes -= chunk.length;
        if (passing.bytes <= 0) {
          hold(all);
          passing.done();
          passing = undefined;
        }
      }
      if (lost.has(from) || to.write(chunk)) return;
      from.pause();
      to.once("drain", readOn);
    });
    from.on("close", () => {
      all.delete(from);
      // Behind what it hasn't written yet, which can hold the reason for the end.
      if (!lost.has(from)) to.end();
    });
    // A "close" follows each error.
    from.on("error", () => {});
  };
  const server = createServer((uplink) => {
    const toSwitch = connect(port, "127.0.0.1");
    connectThrough(uplink, toSwitch, uplinks);
    connectThrough(toSwitch, uplink, switches);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const own = new URL(url);
  own.port = `${(server.address() as AddressInfo).port}`;
  const cut = () => {
    for (const socket of [...uplinks, ...switches]) socket.destroy();
  };
  return {
    url: own.href,
    cut,
    stall() {
      stalled = true;
      for (const socket of [...uplinks, ...switches]) lost.add(socket);
    },
    mend() {
      stalled = false;
    },
    turnTo(other) {
      port = portOf(other);
    },
    hold: (side = "switches") => hold(side === "switches" ? switches : uplinks),
    release() {
      const waits = passing;
      passing = undefined;
      release();
      waits?.done();
    },
    pass(bytes) {
      const { promise, resolve } = Promise.withResolvers<void>();
      if (held === undefined) throw new Error("the proxy holds nothing");
      passing = { from: held, bytes, done: resolve };
      release();
      return promise;
    },
    async [Symbol.asyncDispose]() {
      cut();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Breaks the connections of a proxy, which has no other one until {@link on}. */
export function off(proxy: Proxy): void {
  proxy.stall();
  proxy.cut();
}

/** Lets connections through a proxy again. */
export function on(proxy: Proxy): void {
  proxy.mend();
  // An attempt that has begun meanwhile would wait for an answer.
  proxy.cut();
}
