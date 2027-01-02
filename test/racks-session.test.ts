/**
 * Tests of one end of a connection between two racks, without a rack or a socket: the proofs, what
 * an end takes before and after them, the signs of life, its end, and what waits unsent. The other
 * end is a peer that the test plays, and the time is the test's own.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-connection
 * @decision .agents/decisions/261226_183908-connected-racks.md#the-protocol
 * @decision .agents/decisions/261226_183908-connected-racks.md#bounds
 */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import * as v from "valibot";
import { encode } from "../src/ai/msgpack.ts";
import {
  isOwnAddress,
  OTHER_TOKEN,
  ROOM,
  Session,
  type Socket,
  Token,
} from "../src/racks/session.ts";
import type { Side } from "../src/racks/wire.ts";
import { type Fields, type Hello, proofOf, RawPeer, TOKEN } from "./fixtures/racks/peer.ts";

/** An end under test, and what is around it. */
interface End {
  session: Session<Side>;
  /** The other end, which the test plays. */
  peer: RawPeer;
  /** What its owner has heard, and how it closed its socket, in that order. */
  heard: string[];
  /** The messages that its owner got. */
  taken: Fields[];
  /** The bytes of all that it has given its socket. */
  sent: Uint8Array[];
  /** How many bytes its socket says are unsent. */
  unsent: number;
  /** What its socket does with what it is given: hands it on, drops it, or takes nothing more. */
  socket: "open" | "deaf" | "closed";
  /** What its owner does once both ends have proved themselves. */
  proved: () => void;
  /** What its owner does with a message. */
  take: (message: Fields) => void;
}

const ends: End[] = [];

/**
 * Starts an end whose socket hands each message on at once.
 *
 * @param hello What the peer's hello says other than version 1 and a nonce of its own.
 */
function startEnd(side: Side, hello?: Partial<Hello>): End {
  const end = { heard: [], taken: [], sent: [], unsent: 0, socket: "open" } as unknown as End;
  end.proved = () => end.heard.push("proved");
  end.take = (message) => end.taken.push(message);
  end.peer = new RawPeer(
    side === "switch" ? "uplink" : "switch",
    { send: (data) => end.session.receive(data), close() {} },
    hello,
  );
  const socket: Socket = {
    send(bytes) {
      end.sent.push(bytes);
      if (end.socket === "open") end.peer.take(bytes);
      return end.socket !== "closed";
    },
    buffered: () => end.unsent,
    close: (code, reason) => end.heard.push(`closed with ${code}: ${reason}`),
  };
  end.session = new Session<Side>(side, TOKEN, socket, {
    proved: () => end.proved(),
    message: (message) => end.take(message as unknown as Fields),
    ended: (reason, code) => end.heard.push(`ended with ${code}: ${reason}`),
  });
  ends.push(end);
  return end;
}

/** Starts an end, and has both prove themselves. */
function connect(side: Side): End {
  const end = startEnd(side);
  end.peer.sayHello();
  end.peer.prove();
  expect(end.heard.splice(0)).toEqual(["proved"]);
  end.sent.splice(0);
  end.peer.came.splice(0);
  return end;
}

/** What an end hears that closes its connection itself. */
const closed = (code: number, reason: string) => [
  `closed with ${code}: ${reason}`,
  `ended with ${code}: ${reason}`,
];

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  for (const { session } of ends.splice(0)) session.end("the test is over");
  // An end that is over keeps no timer.
  const timers = jest.getTimerCount();
  jest.useRealTimers();
  expect(timers).toBe(0);
});

const SIDES = [
  ["a switch", "switch"],
  ["an uplink", "uplink"],
] as const;

describe("the proofs", () => {
  test("a switch says hello, and proves itself once the uplink has", () => {
    const { session, peer, heard } = startEnd("switch");
    const hello = peer.came[0] as unknown as Hello;
    expect(peer.came).toEqual([{ t: "hello", v: 1, nonce: expect.any(Uint8Array) }]);
    expect(hello.nonce.length).toBe(32);
    peer.sayHello();
    expect([peer.came.length, session.proved, heard]).toEqual([1, false, []]);
    peer.prove();
    expect(peer.came.slice(1)).toEqual([
      { t: "proof", mac: proofOf("switch", TOKEN, peer.hello, hello) },
    ]);
    expect([session.proved, session.done, heard]).toEqual([true, false, ["proved"]]);

    // What its owner sends as soon as it may comes behind the proof.
    const owned = startEnd("switch");
    owned.proved = () => owned.session.send({ t: "ports", epoch: "a", next: 1, ports: {} });
    owned.peer.sayHello();
    owned.peer.prove();
    expect(owned.peer.came.map(({ t }) => t)).toEqual(["hello", "proof", "ports"]);
  });

  test("an uplink says hello, proves itself on the switch's hello, and waits for its proof", () => {
    const { session, peer, heard } = startEnd("uplink");
    const hello = peer.came[0] as unknown as Hello;
    expect(peer.came).toEqual([{ t: "hello", v: 1, nonce: expect.any(Uint8Array) }]);
    peer.sayHello();
    expect(peer.came.slice(1)).toEqual([
      { t: "proof", mac: proofOf("uplink", TOKEN, hello, peer.hello) },
    ]);
    expect([session.proved, heard]).toEqual([false, []]);
    peer.prove();
    expect([session.proved, session.done, heard]).toEqual([true, false, ["proved"]]);
    expect(peer.came.length).toBe(2);
  });

  test("each connection has a nonce of its own", () => {
    const nonces = [1, 2, 3, 4].map((n) => {
      const { peer } = startEnd(n % 2 === 0 ? "switch" : "uplink");
      return (peer.came[0] as unknown as Hello).nonce.toHex();
    });
    expect(new Set(nonces).size).toBe(4);
  });

  for (const [name, side] of SIDES) {
    test(`${name} ends a connection whose other end has another token, and tells it nothing`, () => {
      const { session, peer, heard, sent, taken } = startEnd(side);
      peer.sayHello();
      const before = peer.came.length;
      peer.prove(`${TOKEN}.`);
      expect(heard).toEqual(closed(1008, OTHER_TOKEN));
      expect([session.done, session.proved]).toEqual([true, false]);
      // No proof of a switch, with which such a peer could try out tokens.
      expect(peer.came.length).toBe(before);
      // Neither the token nor what the peer sends now gets anywhere.
      expect(Buffer.concat(sent).includes(TOKEN)).toBe(false);
      peer.prove();
      peer.send({ t: "alive" });
      expect([heard.length, taken, peer.came.length]).toEqual([2, [], before]);
    });

    test(`${name} ends a connection whose proof isn't 32 bytes`, () => {
      for (const mac of [undefined, "text", new Uint8Array(0), new Uint8Array(31)]) {
        const { peer, heard } = startEnd(side);
        peer.sayHello();
        peer.send({ t: "proof", mac });
        expect(heard).toEqual(closed(1008, OTHER_TOKEN));
      }
    });

    test(`${name} ends a connection with the proof of another one`, () => {
      const earlier = startEnd(side);
      const { peer } = earlier;
      peer.sayHello();
      peer.prove();
      expect(earlier.heard).toEqual(["proved"]);
      // An impostor that has recorded all that the peer of that connection said.
      const hers = peer.side === "uplink" ? [peer.hello, peer.came[0]] : [peer.came[0], peer.hello];
      const mac = proofOf(peer.side, TOKEN, ...(hers as unknown as [Hello, Hello]));
      const later = startEnd(side, peer.hello);
      later.peer.sayHello();
      later.peer.send({ t: "proof", mac });
      expect(later.heard).toEqual(closed(1008, OTHER_TOKEN));
    });

    // @doc docs/guides/connected-racks.md#updating-either-rack
    test(`${name} proves itself to a later version, with both versions in the proofs`, () => {
      const { peer, heard } = startEnd(side, { v: 7 });
      peer.sayHello();
      peer.prove();
      expect(heard).toEqual(["proved"]);
      const own = peer.came[0] as unknown as Hello;
      const hellos =
        side === "uplink" ? ([own, peer.hello] as const) : ([peer.hello, own] as const);
      expect(hellos.map((hello) => hello.v)).toEqual(side === "uplink" ? [1, 7] : [7, 1]);
      expect(peer.came[1]).toEqual({ t: "proof", mac: proofOf(side, TOKEN, ...hellos) });
    });

    test(`${name} ends a connection whose proof is over other versions than the hellos named`, () => {
      // Someone in between who has had both speak an earlier version than they could.
      const { peer, heard } = startEnd(side);
      peer.send({ t: "hello", v: 2, nonce: peer.hello.nonce });
      peer.prove();
      expect(heard).toEqual(closed(1008, OTHER_TOKEN));
    });

    test(`${name} takes a hello with a version and a nonce only`, () => {
      const nonce = new Uint8Array(32);
      for (const [hello, reason] of [
        [{ nonce }, "the other rack named no version"],
        [{ v: "1", nonce }, "the other rack named no version"],
        [{ v: 0, nonce }, "the other rack named no version"],
        [{ v: 1.5, nonce }, "the other rack named no version"],
        [{ v: 1 }, "the other rack sent no nonce"],
        [{ v: 1, nonce: "n".repeat(32) }, "the other rack sent no nonce"],
        [{ v: 1, nonce: new Uint8Array(31) }, "the other rack sent no nonce"],
        [{ v: 1, nonce: new Uint8Array(33) }, "the other rack sent no nonce"],
      ] as const) {
        const { peer, heard } = startEnd(side);
        peer.send({ t: "hello", ...hello });
        expect(heard).toEqual(closed(1002, reason));
      }
    });

    test(`${name} takes nothing but a hello and then a proof`, () => {
      const reason = "the other rack sent something else before its proof";
      const call = { t: "call", id: 1, port: "stock", member: "get", input: 5 };
      const ports = { t: "ports", epoch: "a", next: 1, ports: {} };
      for (const message of [call, ports, { t: "alive" }, { t: 5 }, {}]) {
        const first = startEnd(side);
        first.peer.send(message);
        expect(first.heard).toEqual(closed(1002, reason));
        const second = startEnd(side);
        second.peer.sayHello();
        second.peer.send(message);
        expect(second.heard).toEqual(closed(1002, reason));
        expect([...first.taken, ...second.taken]).toEqual([]);
      }
      const twice = startEnd(side);
      twice.peer.sayHello();
      twice.peer.sayHello();
      expect(twice.heard).toEqual(closed(1002, reason));
      const early = startEnd(side);
      early.peer.prove();
      expect(early.heard).toEqual(closed(1002, reason));
    });

    // @doc docs/reference/limits.md#connected-racks
    test(`${name} takes messages of 1 KiB before the proof, and of 64 MiB after it`, () => {
      const hello = (size: number): Uint8Array => {
        const around = encode({
          t: "hello",
          v: 1,
          nonce: new Uint8Array(32),
          more: "m".repeat(300),
        });
        const more = "m".repeat(300 + size - around.length);
        return encode({ t: "hello", v: 1, nonce: new Uint8Array(32), more });
      };
      const most = startEnd(side);
      most.peer.sendBytes(hello(1024));
      expect(most.heard).toEqual([]);
      const more = startEnd(side);
      more.peer.sendBytes(hello(1025));
      const reason = "the other rack sent a message of more than 1024 bytes";
      expect(more.heard).toEqual(closed(1002, reason));
      // A first piece says enough.
      const piece = new Uint8Array(65_537);
      piece[0] = 1;
      const first = startEnd(side);
      first.session.receive(piece);
      expect(first.heard).toEqual(closed(1002, reason));

      const proved = connect(side);
      for (let count = 0; count < 1024; count++) proved.session.receive(piece);
      expect(proved.heard).toEqual([]);
      proved.session.receive(new Uint8Array(2));
      expect(proved.heard).toEqual(
        closed(1002, "the other rack sent a message of more than 67108864 bytes"),
      );
    });
  }

  test("an uplink ends a connection that sends its own proof back", () => {
    const { peer, heard } = startEnd("uplink");
    // With the uplink's nonce too, so that the proofs differ in the name of their side alone.
    const { nonce } = peer.came[0] as unknown as Hello;
    peer.send({ t: "hello", v: 1, nonce });
    const { mac } = peer.came[1] as { mac: Uint8Array };
    peer.send({ t: "proof", mac });
    expect(heard).toEqual(closed(1008, OTHER_TOKEN));
  });

  // @doc docs/reference/limits.md#connected-racks
  test("a switch gives an uplink 5 s to prove itself, whatever it has said until then", () => {
    const silent = startEnd("switch");
    const greeted = startEnd("switch");
    const proved = connect("switch");
    jest.advanceTimersByTime(3_000);
    greeted.peer.sayHello();
    jest.advanceTimersByTime(1_999);
    expect([...silent.heard, ...greeted.heard]).toEqual([]);
    jest.advanceTimersByTime(1);
    const late = closed(1008, "it didn't prove itself within 5000 ms");
    expect([silent.heard, greeted.heard, proved.heard]).toEqual([late, late, []]);
  });
});

describe("the signs of life", () => {
  for (const [name, side] of SIDES) {
    test(`${name} that has sent nothing for 5 s says that it is there`, () => {
      const { session, peer } = connect(side);
      const count = () => peer.came.splice(0).map(({ t }) => t);
      // The other end goes on, so that only the silence of this one counts.
      const pass = (ms: number) => {
        for (let left = ms; left > 0; left -= 1_000) {
          jest.advanceTimersByTime(1_000);
          peer.send({ t: "alive" });
        }
        return count();
      };
      expect(pass(4_000)).toEqual([]);
      expect(pass(1_000)).toEqual(["alive"]);
      expect(pass(3_000)).toEqual([]);
      session.send({ t: "cancel", id: 1 });
      expect(pass(4_000)).toEqual(["cancel"]);
      expect(pass(6_000)).toEqual(["alive", "alive"]);
    });

    // @doc docs/reference/limits.md#connected-racks
    test(`${name} ends a connection on which nothing came for 15 s`, () => {
      const end = connect(side);
      jest.advanceTimersByTime(10_000);
      end.peer.send({ t: "alive" });
      jest.advanceTimersByTime(14_999);
      expect([end.heard, end.taken]).toEqual([[], []]);
      jest.advanceTimersByTime(1);
      const reason = "nothing came from the other rack for 15000 ms";
      expect(end.heard).toEqual(closed(1001, reason));
    });
  }

  test("before the proofs, an end says nothing of the kind, and an uplink waits for 15 s as well", () => {
    const { peer, heard } = startEnd("uplink");
    jest.advanceTimersByTime(14_999);
    expect([peer.came.length, heard]).toEqual([1, []]);
    jest.advanceTimersByTime(1);
    expect(heard).toEqual(closed(1001, "nothing came from the other rack for 15000 ms"));
  });
});

describe("the messages after the proofs", () => {
  const call = { t: "call", id: 1, port: "stock", member: "get", input: 5 };
  const ports = { t: "ports", epoch: "a", next: 1, ports: {} };

  test("each end passes on the messages of the other side, and takes what came with the proof", () => {
    const sw = startEnd("switch");
    sw.peer.sayHello();
    sw.peer.prove();
    sw.peer.send(call);
    sw.peer.send({ t: "alive" });
    sw.peer.send({ t: "cancel", id: 1 });
    expect([sw.heard, sw.taken]).toEqual([["proved"], [call, { t: "cancel", id: 1 }]]);
    const up = connect("uplink");
    up.peer.send(ports);
    expect([up.heard, up.taken]).toEqual([[], [ports]]);
  });

  test("a message of several pieces goes and comes whole", () => {
    const { session, peer, taken, sent } = connect("switch");
    const input = new Uint8Array(200_000).fill(5);
    peer.send({ ...call, input });
    session.send({ t: "result", id: 1, ok: true, value: input });
    expect(sent.length).toBe(4);
    expect(Buffer.compare(taken[0]?.input as Uint8Array, input)).toBe(0);
    expect(Buffer.compare(peer.came[0]?.value as Uint8Array, input)).toBe(0);
  });

  for (const [name, side] of SIDES) {
    test(`${name} ends a connection on a message that it doesn't take, and says what was wrong`, () => {
      const other = side === "switch" ? ports : call;
      const wrong: [(peer: RawPeer) => void, string][] = [
        [(peer) => peer.socket.send("text"), "the other rack sent text"],
        [
          (peer) => peer.socket.send(new Uint8Array([5, 1])),
          "the other rack sent a piece without its first byte",
        ],
        [
          (peer) => peer.sendBytes(new Uint8Array([0xc1])),
          "the other rack sent bytes that aren't a message: the byte 0xc1 at byte 0 starts a type that the container doesn't hold",
        ],
        [
          (peer) => peer.send(other),
          `the other rack sent a message of a kind that this side doesn't take: ${other.t}`,
        ],
        [
          (peer) => peer.send({ t: "stream", s: 1, k: "credit", bytes: 0 }),
          "the other rack sent a malformed message: stream",
        ],
        [
          (peer) => peer.sayHello(),
          "the other rack sent a message of a kind that this side doesn't take: hello",
        ],
      ];
      for (const [send, reason] of wrong) {
        const { peer, heard, taken } = connect(side);
        send(peer);
        expect(heard.at(-1)).toBe(`ended with 1002: ${reason}`);
        peer.send({ t: "alive" });
        expect([heard.length, taken]).toEqual([2, []]);
      }
    });
  }

  test("a message that the owner of an end refuses ends the connection with the owner's reason", () => {
    const end = connect("switch");
    end.take = ({ t }) => {
      throw new Error(`no ${t} now`);
    };
    end.peer.send(call);
    expect(end.heard).toEqual(closed(1002, "no call now"));
  });
});

describe("the end of a connection", () => {
  test("an end says once that it is over, and sends and takes nothing after it", () => {
    for (const finish of [
      (end: End) => end.session.end("it is done"),
      (end: End) => end.session.lost("it closed with 1000", 1000),
    ]) {
      const end = connect("switch");
      finish(end);
      const { heard, session, peer } = end;
      const before = [...heard];
      session.end("again", 1008);
      session.lost("again", 1006);
      session.send({ t: "alive" });
      peer.send({ t: "cancel", id: 1 });
      expect([heard, end.taken, end.sent, session.done]).toEqual([before, [], [], true]);
    }
  });

  test("an end closes its socket with its code, and one whose socket has gone doesn't", () => {
    const over = connect("uplink");
    over.session.end("it is done");
    expect(over.heard).toEqual(closed(1000, "it is done"));
    const lost = connect("uplink");
    lost.session.lost("it closed with 1006", 1006);
    expect(lost.heard).toEqual(["ended with 1006: it closed with 1006"]);
  });

  test("a close frame gets the 123 bytes of the reason that it holds, and the owner the whole", () => {
    const { session, heard } = connect("switch");
    const reason = `a${"é".repeat(100)}`;
    session.end(reason, 1002);
    expect(heard).toEqual([`closed with 1002: a${"é".repeat(61)}`, `ended with 1002: ${reason}`]);
    for (const size of [123, 124]) {
      const exact = connect("switch");
      exact.session.end("r".repeat(size), 1002);
      expect(exact.heard[0]).toBe(`closed with 1002: ${"r".repeat(123)}`);
    }
  });

  test("an end stops in the middle of a message when its socket takes no more", () => {
    const end = connect("switch");
    end.socket = "closed";
    end.session.send({ t: "result", id: 1, ok: true, value: "a".repeat(200_000) });
    expect([end.sent.length, end.heard]).toEqual([1, []]);
  });
});

describe("what waits unsent", () => {
  const MIB = 1024 * 1024;

  // @doc docs/reference/limits.md#connected-racks
  test("a connection ends that would have more than 256 MiB unsent", () => {
    const end = connect("switch");
    const message = { t: "result", id: 1, ok: true, value: 5 } as const;
    const { length } = encode(message);
    end.unsent = 256 * MIB - length;
    end.session.send(message);
    expect([end.peer.came.length, end.heard]).toEqual([1, []]);
    end.unsent++;
    end.session.send(message);
    const reason = "the connection has more than 268435456 bytes unsent";
    expect([end.peer.came.length, end.heard]).toEqual([1, closed(1013, reason)]);
  });

  test("an error goes without its data when it would take the unsent bytes beyond 128 MiB", () => {
    const end = connect("switch");
    const error = { code: "NO_STOCK", message: "none left", data: "d".repeat(10_000) };
    const message = { t: "result", id: 1, ok: false, error } as const;
    end.unsent = 128 * MIB - encode(message).length;
    expect(end.session.room()).toBe(encode(message).length);
    expect(end.session.room(1_000)).toBe(encode(message).length - 1_000);
    end.session.send(message);
    end.unsent++;
    end.session.send(message);
    const { data: _, ...plain } = error;
    expect(end.peer.came.map((came) => came.error)).toEqual([error, plain]);
  });

  test("the pieces of streams count until the socket has sent them", () => {
    const end = connect("switch");
    end.socket = "deaf";
    const { session } = end;
    expect(session.pieces).toBe(0);
    // What the socket got before has gone. Each message takes its first byte along.
    end.unsent = 101 + 51 + 201;
    session.sendPiece(new Uint8Array(100));
    session.sendBytes(new Uint8Array(50));
    session.sendPiece(new Uint8Array(200));
    expect(session.pieces).toBe(300);
    end.unsent = 51 + 201 + 1;
    expect(session.pieces).toBe(300);
    end.unsent = 51 + 201;
    expect(session.pieces).toBe(200);
    end.unsent = 1;
    expect(session.pieces).toBe(200);
    end.unsent = 0;
    expect(session.pieces).toBe(0);
    // A new one counts beside those that have gone.
    end.unsent = ROOM;
    session.sendPiece(new Uint8Array(ROOM));
    expect(session.pieces).toBe(ROOM);
  });
});

describe("what both devices check", () => {
  test("an address of the machine itself is a loopback address, and no name", () => {
    for (const host of ["127.0.0.1", "127.8.9.10", "::1", "0:0:0:0:0:0:0:1"]) {
      expect([host, isOwnAddress(host)]).toEqual([host, true]);
    }
    for (const host of [
      ...["localhost", "LOCALHOST", "127.0.0.1.example", "stock.example", ""],
      ...["0.0.0.0", "::", "10.0.0.1", "128.0.0.1", "fe80::1", "::2"],
      // Of a URL, whose brackets the uplink takes off.
      ...["[::1]", "[::]"],
    ]) {
      expect([host, isOwnAddress(host)]).toEqual([host, false]);
    }
  });

  test("a token has 32 characters or more, and its refusal doesn't quote it", () => {
    expect(v.parse(Token, "t".repeat(32))).toBe("t".repeat(32));
    for (const token of ["s".repeat(31), 53_535_353, { s3cret: 1 }, undefined]) {
      const { success, issues } = v.safeParse(Token, token);
      expect(success).toBe(false);
      expect(issues?.map(({ message }) => message)).toEqual([
        "the token of connected racks is a text of at least 32 characters",
      ]);
    }
  });
});
