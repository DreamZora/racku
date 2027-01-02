import { device, RackError } from "racku";
import { Stock } from "../connectors.ts";

const ends: Record<string, string> = {};
const held = new Map<string, () => void>();
let n = 0;

const codeOf = (reason: unknown) => (reason instanceof RackError ? reason.code : String(reason));

/** The provider of the tests of connected racks. */
export default device({
  model: "stock",
  provides: { stock: Stock },
  powerOn: (ctx) => ({
    stock: {
      echo: (value) => value,
      next: (more) => more,
      text: (size) => "x".repeat(size),
      deadline: (_, call) => call.deadline,
      fail({ code, message, data, odd }) {
        if (code === undefined) throw new Error(message);
        throw new RackError(code, message, odd ? { found: /x/ } : data);
      },
      odd({ stream }) {
        if (!stream) return { found: /x/ };
        const cancel = (reason: unknown) => {
          ends.stream = codeOf(reason);
        };
        return { found: /x/, body: new ReadableStream({ cancel }) };
      },
      hold(key, { signal }) {
        ends[key] = "held";
        return new Promise((resolve, reject) => {
          held.set(key, () => {
            ends[key] = "released";
            resolve(key);
          });
          signal.addEventListener("abort", () => {
            if (ends[key] !== "held") return;
            ends[key] = codeOf(signal.reason);
            reject(signal.reason);
          });
        });
      },
      release: (key) => held.get(key)?.(),
      follow(key, { signal }) {
        const hear = (what: string, reason: unknown) => {
          ends[key] += `, ${what} ${codeOf(reason)}`;
        };
        ends[key] = "held";
        signal.addEventListener("abort", () => hear("signal", signal.reason));
        return new ReadableStream({
          start: (stream) => stream.enqueue(new Uint8Array(1)),
          cancel: (reason) => hear("cancel", reason),
        });
      },
      ends: () => ends,
      move({ count, size = 0, odd }) {
        const what = odd ? /x/ : "x".repeat(size);
        for (let i = 0; i < count; i++) void ctx.emit.stock.moved({ n: ++n, what });
        return n;
      },
    },
  }),
});
