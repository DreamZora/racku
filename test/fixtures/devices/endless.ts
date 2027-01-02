import { EventEmitter, once } from "node:events";
import { device, type RackError } from "racku";
import { Http, httpHandler } from "racku/std";

/** Which instance this is: every instance of the device has its own. */
const instance = Math.random().toString(36).slice(2, 8);
/** The sources made so far, those of them that have yet to stop, and what their `signal`s said. */
let made = 0;
let open = 0;
const heard: string[] = [];
const encoder = new TextEncoder();
/** Brings nothing, so that whoever waits for its news waits until the `signal` ends that. */
const quiet = new EventEmitter();

function start(): void {
  made++;
  open++;
}

/** What nobody can send. */
const ODD: Record<string, unknown> = {
  number: 7,
  object: { text: "piece\n" },
  blob: new Blob(["piece\n"]),
  null: null,
  undefined: undefined,
};

/** Makes a piece every `gap` ms, and closes its stream once `signal` aborts. */
function timed<T>(signal: AbortSignal, gap: number, piece: () => T): ReadableStream<T> {
  return new ReadableStream<T>({
    start(controller) {
      start();
      controller.enqueue(piece());
      const timer = setInterval(() => controller.enqueue(piece()), gap);
      signal.addEventListener("abort", () => {
        clearInterval(timer);
        controller.close();
        heard.push((signal.reason as RackError).code);
        open--;
      });
    },
  });
}

/** As Bun's guide to server-sent events makes one, which cleans up as the stream is cancelled. */
function guided(gap: number): ReadableStream<string> {
  let timer: ReturnType<typeof setInterval>;
  return new ReadableStream({
    start(controller) {
      start();
      controller.enqueue("piece\n");
      timer = setInterval(() => controller.enqueue("piece\n"), gap);
    },
    cancel() {
      clearInterval(timer);
      open--;
    },
  });
}

/** Answers that don't end by themselves, in the ways in which handlers for Bun's server make them. */
const ANSWERS: Record<string, (signal: AbortSignal, gap: number) => Response | Promise<Response>> =
  {
    bytes: (signal, gap) => new Response(timed(signal, gap, () => encoder.encode("piece\n"))),
    text: (signal, gap) => new Response(timed(signal, gap, () => "piece\n")),
    guide: (_signal, gap) => new Response(guided(gap)),
    // By the time it makes its stream, the client can have left.
    async late(_signal, gap) {
      await Bun.sleep(100);
      return new Response(guided(gap));
    },
    transformed: (signal, gap) =>
      new Response(timed(signal, gap, () => "piece\n").pipeThrough(new TextEncoderStream())),
    direct(signal, gap) {
      const stream = new ReadableStream({
        type: "direct",
        async pull(controller) {
          start();
          while (!signal.aborted) {
            controller.write("piece\n");
            await controller.flush();
            await Bun.sleep(gap);
          }
          controller.close();
          open--;
        },
      });
      return new Response(stream);
    },
    generated(_signal, gap) {
      async function* pieces() {
        start();
        try {
          for (;;) {
            yield "piece\n";
            await Bun.sleep(gap);
          }
        } finally {
          open--;
        }
      }
      return new Response(pieces());
    },
    waiting(signal) {
      async function* news() {
        start();
        try {
          yield "piece\n";
          for (;;) {
            await once(quiet, "news", { signal });
            yield "piece\n";
          }
        } finally {
          open--;
        }
      }
      return new Response(news());
    },
  };

export default device({
  model: "endless",
  provides: { http: Http },
  powerOn: () => ({
    http: httpHandler((request) => {
      const { pathname, searchParams } = new URL(request.url);
      const gap = Number(searchParams.get("gap") ?? 5);
      const answer = ANSWERS[pathname.slice(1)];
      if (answer !== undefined) return answer(request.signal, gap);
      const odd = searchParams.get("odd");
      if (odd !== null) {
        // `after` good pieces, then what nobody can send.
        let good = Number(searchParams.get("after"));
        return new Response(timed(request.signal, gap, () => (good-- > 0 ? "piece\n" : ODD[odd])));
      }
      return Response.json({ instance, made, open, heard });
    }),
  }),
});
