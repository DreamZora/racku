/**
 * Holds the reference under docs/reference/ to the code, in both directions: every export, error
 * code, command, flag, and log entry it lists exists, and everything of those kinds that the code
 * has is listed.
 *
 * @decision .agents/decisions/261119_055008-documentation.md#tests-that-hold-the-documentation
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { ROOT } from "./fixtures/app.ts";

const read = (path: string) => Bun.file(join(ROOT, path)).text();

/** The source files under `src/`, as text. */
async function sources(): Promise<string[]> {
  const paths = [...new Bun.Glob("**/*.ts").scanSync(join(ROOT, "src"))].sort();
  return Promise.all(paths.map((path) => read(join("src", path))));
}

/** The rows of the tables in `markdown` whose header is `header`, each as its cells. */
function rows(markdown: string, header: string): string[][] {
  const result: string[][] = [];
  let inside = false;
  for (const line of markdown.split("\n")) {
    if (line === header) inside = true;
    else if (!line.startsWith("|")) inside = false;
    else if (inside && !line.startsWith("|---")) {
      result.push(
        line
          .slice(1, -1)
          .split(" | ")
          .map((cell) => cell.trim()),
      );
    }
  }
  return result;
}

/** The names that a cell lists in code spans, such as `` `--url <url>`, `--token-file <file>` ``. */
function names(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map((match) => (match[1] ?? "").split(/[ (]/)[0] ?? "");
}

/** The text of each code span in a cell. */
function spans(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
}

/**
 * The members of each object type of a type or an interface in a source, an optional one's name
 * with its `?`: by the text of its member `type`, such as `start`, or by "" for one without.
 */
function membersOf(source: string, declaration: string): Map<string, string[]> {
  const start = source.indexOf(declaration);
  if (start < 0) throw new Error(`no ${declaration}`);
  const text = source.slice(start, source.indexOf("\n\n", start)).replace(/\/\*[\s\S]*?\*\//g, "");
  const result = new Map<string, string[]>();
  let depth = 0;
  let begun = 0;
  for (const [at, letter] of [...text].entries()) {
    if (letter === "{" && ++depth === 1) begun = at + 1;
    if (letter !== "}" || --depth > 0) continue;
    // What nested types hold isn't a member of this one.
    const body = text.slice(begun, at).replace(/\{[^{}]*\}/g, "nested");
    const members = [...body.matchAll(/(?:^|;)\s*(\w+\??): ([^;]*)/g)];
    const kind = members.find(([, name]) => name === "type")?.[2] ?? "";
    result.set(
      kind.replaceAll('"', ""),
      members.map(([, name = ""]) => name).filter((name) => name !== "type"),
    );
  }
  return result;
}

/** The names an entry point exports, types included. */
function exportsOf(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"[^"]+"/g)) {
    for (const item of (match[1] ?? "").split(",")) {
      const name = item.trim().replace(/^type\s+/, "");
      if (name !== "") found.push(name);
    }
  }
  const declaration =
    /^export\s+(?:async\s+)?(?:function\*?|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
  for (const match of text.matchAll(declaration)) found.push(match[1] ?? "");
  return found.sort();
}

// @doc docs/reference/api.md#racku
// @doc docs/reference/api.md#connectors
// @doc docs/reference/api.md#devices
// @doc docs/reference/api.md#errors
// @doc docs/reference/api.md#listeners
// @doc docs/reference/api.md#manifests
// @doc docs/reference/api.md#start
// @doc docs/reference/api.md#the-rack-handle
// @doc docs/reference/api.md#metrics
// @doc docs/reference/api.md#logs
// @doc docs/reference/api.md#schemas
// @doc docs/reference/api.md#rackustd
// @doc docs/reference/api.md#standard-connectors
// @doc docs/reference/api.md#standard-devices
// @doc docs/reference/api.md#http-handlers
// @doc docs/reference/api.md#rackubench
// @doc docs/reference/api.md#the-bench
// @doc docs/reference/api.md#device-files-of-the-bench
// @doc docs/reference/api.md#rackuai
// @doc docs/reference/api.md#chat
// @doc docs/reference/api.md#generation
// @doc docs/reference/api.md#decisions
// @doc docs/reference/api.md#http-descriptions
// @doc docs/reference/api.md#vendors
// @doc docs/reference/api.md#agents
// @doc docs/reference/api.md#errors-and-extensions
// @doc docs/reference/api.md#the-container-and-server-sent-events
test("the API reference lists every export of the four entry points, and nothing else", async () => {
  const api = await read("docs/reference/api.md");
  const entries = {
    racku: "src/index.ts",
    "racku/std": "src/std/index.ts",
    "racku/bench": "src/bench.ts",
    // @decision .agents/decisions/261128_012949-ai-api-formats.md#impact
    "racku/ai": "src/ai/index.ts",
  };
  for (const [entry, file] of Object.entries(entries)) {
    const start = api.indexOf(`\n## ${entry}\n`);
    expect(start).toBeGreaterThan(-1);
    const end = api.indexOf("\n## ", start + 1);
    const part = api.slice(start, end === -1 ? undefined : end);
    const listed = rows(part, "| Export | Kind | What it is |").flatMap(([name = ""]) =>
      names(name),
    );
    expect({ entry, listed: listed.sort() }).toEqual({
      entry,
      listed: exportsOf(await read(file)),
    });
  }
  const kinds = ["function", "class", "constant", "type"];
  const unknown = rows(api, "| Export | Kind | What it is |").filter(
    ([, kind = ""]) => !kinds.includes(kind),
  );
  expect(unknown).toEqual([]);
});

// @doc docs/reference/api.md#start
// @doc docs/reference/limits.md#timeouts
// @doc docs/reference/limits.md#queues-and-backlogs
// @doc docs/reference/limits.md#supervision-and-history
test("the defaults of start() in the reference are the ones the code has", async () => {
  const source = await read("src/rack.ts");
  const from = source.indexOf("constructor(manifest: RackManifest, options: StartOptions)");
  const body = source.slice(from, source.indexOf("\n  }\n", from));
  const defaults: Record<string, number> = {};
  for (const [, name = "", value = ""] of body.matchAll(/options\.(\w+) \?\? ([\d_]+)\b/g)) {
    defaults[name] = Number(value.replaceAll("_", ""));
  }
  expect(body).toContain("options.queueLimit ?? QUEUE_LIMIT");
  const limit =
    /export const QUEUE_LIMIT = ([\d_]+);/.exec(await read("src/protocol.ts"))?.[1] ?? "";
  defaults.queueLimit = Number(limit.replaceAll("_", ""));
  expect(body).toContain("options.logLimit ?? LOG_LIMIT");
  defaults.logLimit = (await import("../src/logbudget.ts")).LOG_LIMIT;

  const api = await read("docs/reference/api.md");
  const listed: Record<string, number> = {};
  for (const [option = "", value = ""] of rows(api, "| `start` option | Default | Meaning |")) {
    const number = /^(\d[\d ]*)(?: ms)?$/.exec(value)?.[1];
    if (number !== undefined) listed[names(option)[0] ?? ""] = Number(number.replaceAll(" ", ""));
  }
  expect(listed).toEqual(defaults);
  expect(Object.keys(listed).sort()).toEqual([
    "callTimeout",
    "drainTimeout",
    "historyLimit",
    "hookTimeout",
    "logLimit",
    "probation",
    "queueLimit",
    "watchdog",
  ]);
});

// @doc docs/reference/limits.md#supervision-and-history
// @doc docs/reference/limits.md#the-dashboard
// @doc docs/reference/limits.md#rack-ctl
// @decision .agents/decisions/261124_055114-rack-dashboard.md#bounds
test("the bounds of the feed, the dashboard, and its page in the reference are the ones the code has", async () => {
  const dashboard = await import("../src/dashboard/server.ts");
  const { FEED_LIMIT: PAGE_RECORDS } = await import("../src/dashboard/page/feed.ts");
  const { READINGS_PER_DEVICE } = await import("../src/dashboard/page/rates.ts");
  const { POLL_INTERVALS } = await import("../src/dashboard/page/poller.ts");
  const rack = await read("src/rack.ts");
  const constant = (name: string) =>
    Number(new RegExp(`const ${name} = ([\\d_]+);`).exec(rack)?.[1]?.replaceAll("_", ""));
  /** A number as the reference writes it, with a space between each group of three digits. */
  const spaced = (value: number) => String(value).replace(/\B(?=(\d{3})+$)/g, " ");

  const limits = await read("docs/reference/limits.md");
  const bounds = new Map(
    rows(limits, "| Bound | Value | Beyond it |").map(([bound = "", value = ""]) => [bound, value]),
  );
  const value = (bound: string) => bounds.get(bound) ?? `no row "${bound}"`;
  expect(value("Records of the feed of recent events, which `events()` reads")).toBe(
    spaced(constant("FEED_LIMIT")),
  );
  expect(value("One record of the feed, as JSON")).toBe(
    `${spaced(constant("RECORD_MAX"))} characters`,
  );
  expect(limits).toContain(`its messages are cut to ${spaced(constant("CUT_MESSAGE"))} characters`);
  expect(value("Requests of `rack dashboard` that wait for the rack")).toBe(
    String(dashboard.WAITING_LIMIT),
  );
  expect(value("A request's body")).toBe(`${dashboard.BODY_LIMIT / 1024} KiB`);
  expect(value("A read's wait for the rack")).toStartWith(`${dashboard.READ_TIMEOUT_MS / 1000} s,`);
  expect(value("An operation's wait for the rack")).toBe(
    `${dashboard.OPERATION_TIMEOUT_MS / 60_000} minutes`,
  );
  expect(value("A read's wait of `rack ctl`: `status`, `metrics`, `history`, and `events`")).toBe(
    `${dashboard.READ_TIMEOUT_MS / 1000} s`,
  );
  expect(
    value("An operation's wait of `rack ctl`: `reload`, `swap`, `restart`, `rollback`, and `stop`"),
  ).toBe(`${dashboard.OPERATION_TIMEOUT_MS / 60_000} minutes`);
  expect(value("Records of the feed that the page keeps")).toBe(spaced(PAGE_RECORDS));
  expect(value("Readings of the counters that the page keeps per device, for its charts")).toBe(
    String(READINGS_PER_DEVICE),
  );
  expect(POLL_INTERVALS).toEqual({ status: 1_000, history: 1_000, events: 1_000, metrics: 2_000 });
  expect(limits).toContain(
    "The page asks for the rack's state, its history, and its events every second, and for its counters every 2 seconds",
  );
});

// @doc docs/reference/limits.md#supervision-and-history
// @decision .agents/decisions/261211_073412-device-log-data.md#bounds
test("the bound of a device's log data in the reference is the one the code has", async () => {
  const { LOG_DATA_MAX } = await import("../src/errors.ts");
  const limits = await read("docs/reference/limits.md");
  const bounds = new Map(
    rows(limits, "| Bound | Value | Beyond it |").map(([bound = "", value = ""]) => [bound, value]),
  );
  expect(
    bounds.get("A device's log data, as JSON, which its own thread writes as it calls `ctx.log`"),
  ).toBe(`${String(LOG_DATA_MAX).replace(/\B(?=(\d{3})+$)/g, " ")} characters`);
});

// @doc docs/reference/limits.md#supervision-and-history
// @decision .agents/decisions/261212_044259-log-entry-bounds.md#bounds
test("the bound of a log entry's message, and of a device's text in the rack's own messages, in the reference is the one the code has", async () => {
  const { LOG_MESSAGE_MAX } = await import("../src/errors.ts");
  const limits = await read("docs/reference/limits.md");
  const values = rows(limits, "| Bound | Value | Beyond it |")
    .filter(
      ([bound = ""]) =>
        bound.startsWith("A log entry's message") ||
        bound.startsWith("A device's text that the rack joins"),
    )
    .map(([, value = ""]) => value);
  const bound = `${String(LOG_MESSAGE_MAX).replace(/\B(?=(\d{3})+$)/g, " ")} characters`;
  expect(values).toEqual([bound, bound]);
});

// @doc docs/reference/limits.md#supervision-and-history
// @decision .agents/decisions/261223_192543-log-budget.md#the-budget
test("the bounds of what an instance logs in a window, in the reference, are the ones the code has", async () => {
  const { LOG_ENTRY_CHARACTERS, LOG_LIMIT, LOG_WINDOW } = await import("../src/logbudget.ts");
  const spaced = (count: number) => String(count).replace(/\B(?=(\d{3})+$)/g, " ");
  const bounds = rows(await read("docs/reference/limits.md"), "| Bound | Value | Beyond it |");
  expect(
    bounds.filter(([bound = ""]) =>
      bound.includes(
        `: entries of one level that an instance logs in a window of ${LOG_WINDOW / 1_000} s,`,
      ),
    ),
  ).toEqual([
    [
      expect.any(String),
      `${spaced(LOG_LIMIT)}, also the least that it takes. Their messages and data, as JSON, hold at most ${LOG_ENTRY_CHARACTERS} characters for each entry of the limit, all together, so ${spaced(LOG_LIMIT * LOG_ENTRY_CHARACTERS)} by default`,
      expect.any(String),
    ],
  ]);
});

// @doc docs/reference/limits.md#supervision-and-history
// @doc docs/guides/faults.md#hangs-and-watchdogs
// @decision .agents/decisions/261224_082911-watchdogs-armed-in-a-second.md#decision
test("the bounds of a device's watchdogs, in the reference and the guide, are the ones the code has", async () => {
  const { WATCHDOG_LIMIT, WATCHDOG_RATE } = await import("../src/protocol.ts");
  const bounds = rows(await read("docs/reference/limits.md"), "| Bound | Value | Beyond it |");
  const value = (name: string) => bounds.find(([bound = ""]) => bound === name)?.[1];
  expect(value("Armed watchdogs of a device")).toBe(String(WATCHDOG_LIMIT));
  expect(
    value("Watchdogs that an instance arms in a second and of which the rack hears at once"),
  ).toBe(String(WATCHDOG_RATE));
  const guide = await read("docs/guides/faults.md");
  expect(guide).toContain(`A device can have ${WATCHDOG_LIMIT} armed at once.`);
  expect(guide).toContain(`of the first ${WATCHDOG_RATE} that an instance arms in a second`);
});

// @doc docs/reference/api.md#the-rack-handle
test("the rack handle's table lists every method of RackHandle, with the type it returns", async () => {
  const source = await read("src/rack.ts");
  const from = source.indexOf("export interface RackHandle {");
  const body = source.slice(from, source.indexOf("\n}\n", from));
  const methods: Record<string, string> = {};
  for (const [, name = "", returns = ""] of body.matchAll(/^ {2}(\w+)\(.*\): (.+);$/gm)) {
    methods[name] = returns;
  }
  expect(Object.keys(methods)).toHaveLength(14);

  const api = await read("docs/reference/api.md");
  const listed: Record<string, string> = {};
  for (const [method = "", returns = ""] of rows(api, "| Method | Returns | Purpose |")) {
    for (const name of names(method)) listed[name] = spans(returns).join(" ");
  }
  expect(listed).toEqual(methods);
});

// @doc docs/reference/limits.md#supervision-and-history
// @doc docs/reference/reports.md#metrics
// @doc docs/guides/devices.md#data-and-errors
// @decision .agents/decisions/261224_100858-error-codes-in-counters.md#decision
test("the bound of a counter's error codes, in the reference, is the one the code has", async () => {
  const { CODES_MAX, OTHER_CODES } = await import("../src/metrics.ts");
  const { REPORTED_CODE_MAX } = await import("../src/errors.ts");
  const bounds = rows(await read("docs/reference/limits.md"), "| Bound | Value | Beyond it |");
  const row = bounds.find(([bound = ""]) => bound.startsWith("Error codes that each counter"));
  expect(row?.slice(1)).toEqual([
    `The first ${CODES_MAX}, and racku's own always, each of at most ${REPORTED_CODE_MAX} characters`,
    `The failures with further codes count together, under \`${OTHER_CODES}\`.`,
  ]);
  expect(await read("docs/guides/devices.md")).toContain(`only the first ${CODES_MAX} codes apart`);
  const reports = await read("docs/reference/reports.md");
  expect(reports).toContain(`keeps the first ${CODES_MAX} error codes apart`);
  expect(reports).toContain(`further ones together, under \`${OTHER_CODES}\`.`);
});

// @doc docs/reference/errors.md#codes
// @doc docs/reference/errors.md#codes-of-the-standard-devices
test("the error codes reference lists every code that the rack and the standard devices raise", async () => {
  const errors = await read("docs/reference/errors.md");
  const code = (await sources()).join("\n");
  const rack = [...new Set(code.match(/"RACK_[A-Z_]+"/g) ?? [])].map((c) => c.slice(1, -1)).sort();
  const listed = rows(errors, "| Code | Meaning |").flatMap(([cell = ""]) => names(cell));
  expect(listed.sort()).toEqual(rack);
  // A counter of errors keeps the codes of this list apart at any time.
  const { RACK_CODES } = await import("../src/errors.ts");
  expect([...RACK_CODES].sort() as string[]).toEqual(rack);
  const std =
    (
      await Promise.all(
        [...new Bun.Glob("*.ts").scanSync(join(ROOT, "src", "std"))].map((path) =>
          read(join("src", "std", path)),
        ),
      )
    )
      .join("\n")
      .match(/RackError\(\s*"([A-Z_]+)"/g)
      ?.map((c) => /"([A-Z_]+)"/.exec(c)?.[1] ?? "")
      .filter((c) => !c.startsWith("RACK_")) ?? [];
  const listedStd = rows(errors, "| Code | Device | Meaning |").flatMap(([cell = ""]) =>
    names(cell),
  );
  expect(listedStd.sort()).toEqual([...new Set(std)].sort());
});

// @doc docs/reference/errors.md#codes-of-rackuai
// @decision .agents/decisions/261128_012949-ai-api-formats.md#errors
test("the error codes reference lists every code that racku/ai raises", async () => {
  const errors = await read("docs/reference/errors.md");
  const code = (
    await Promise.all(
      [...new Bun.Glob("**/*.ts").scanSync(join(ROOT, "src", "ai"))].map((path) =>
        read(join("src", "ai", path)),
      ),
    )
  ).join("\n");
  const raised = [...new Set(code.match(/"AI_[A-Z]+"/g) ?? [])].map((c) => c.slice(1, -1)).sort();
  const listed = rows(errors, "| Code | What it means |").flatMap(([cell = ""]) => names(cell));
  expect(listed.sort()).toEqual(raised);
});

// @doc docs/reference/cli.md#commands
// @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
// @doc docs/reference/cli.md#flags-of-rack-plan
// @doc docs/reference/cli.md#operations-of-rack-ctl
// @doc docs/reference/cli.md#flags-of-rack-ctl
// @doc docs/reference/cli.md#flags-of-rack-compile
// @doc docs/reference/cli.md#flags-of-rack-dashboard
// @doc docs/reference/cli.md#the-command-line-of-an-executable
// @doc docs/reference/ai.md#streams-of-the-chat-apis
test("the reference's table of the chat events has every event and field that the form has", async () => {
  const reference = await read("docs/reference/ai.md");
  const events = membersOf(await read("src/ai/chat/form.ts"), "export type ChatStreamEvent =");
  const listed = rows(reference, "| Event | Fields | What it says |").map(
    ([event = "", fields = ""]) => [names(event)[0], names(fields)],
  );
  // The list below the table has what most events have: their choice, and extensions.
  const shared = ["choice?", "extensions?"];
  expect(listed).toEqual(
    [...events].map(([event, fields]) => [event, fields.filter((name) => !shared.includes(name))]),
  );
  expect([...events.values()].every((fields) => fields.includes("extensions?"))).toBe(true);
  const [, chosen = ""] = /^- (.*) have the field `choice` too/m.exec(reference) ?? [];
  expect(names(chosen)).toEqual(
    [...events].filter(([, fields]) => fields.includes("choice?")).map(([event]) => event),
  );
});

// @doc docs/reference/ai.md#events-of-a-run
// @doc docs/reference/ai.md#the-state-of-a-run
test("the reference's tables of an agent's events and pending calls have every field that the code has", async () => {
  const reference = await read("docs/reference/ai.md");
  const form = await read("src/ai/agent/form.ts");
  const listed = rows(reference, "| Event | Fields | When it comes |").map(
    ([event = "", fields = ""]) => [names(event)[0], names(fields)],
  );
  expect(listed).toEqual([...membersOf(form, "export type AgentEvent =")]);
  const [call = []] = membersOf(form, "export interface AgentPendingCall").values();
  const fields = rows(reference, "| Field | What it holds |").flatMap(([cell = ""]) => names(cell));
  expect(fields).toEqual(call.map((name) => name.replace("?", "")));
  const statuses = /export type AgentStatus = ([^;]*);/.exec(form)?.[1] ?? "";
  const [, told = ""] = /^- `status` is ([^.]*)\./m.exec(reference) ?? [];
  expect(names(told)).toEqual([...statuses.matchAll(/"(\w+)"/g)].map(([, name = ""]) => name));
});

test("the reference of the rack command lists every command, flag, and operation", async () => {
  const cli = await read("docs/reference/cli.md");
  const source = await read("src/cli.ts");
  const flagsOf = (command: string) =>
    (new RegExp(`^ {2}${command}: \\[([^\\]]*)\\]`, "m").exec(source)?.[1] ?? "")
      .split(",")
      .map((flag) => flag.trim().replace(/^"|"$/g, ""))
      .filter(Boolean)
      .sort();
  const section = (title: string) => {
    const start = cli.indexOf(`\n## ${title}\n`);
    expect(start).toBeGreaterThan(-1);
    const end = cli.indexOf("\n## ", start + 1);
    return cli.slice(start, end === -1 ? undefined : end);
  };
  const listedFlags = (title: string) =>
    [
      ...new Set(rows(section(title), "| Flag | Meaning |").flatMap(([cell = ""]) => names(cell))),
    ].sort();

  const commands = rows(section("Commands"), "| Command | Does |").map(
    ([cell = ""]) => /`rack (\w+)/.exec(cell)?.[1] ?? "",
  );
  expect(commands.sort()).toEqual(["compile", "ctl", "dashboard", "dev", "plan", "start"]);
  expect(flagsOf("start")).toEqual(flagsOf("dev"));
  expect(listedFlags("Flags of rack start and rack dev")).toEqual(flagsOf("start"));
  expect(listedFlags("Flags of rack plan")).toEqual(flagsOf("plan"));
  expect(listedFlags("Flags of rack compile")).toEqual(flagsOf("compile"));
  expect(listedFlags("Flags of rack ctl")).toEqual(flagsOf("ctl"));
  // @decision .agents/decisions/261124_055114-rack-dashboard.md#documentation
  expect(listedFlags("Flags of rack dashboard")).toEqual(flagsOf("dashboard"));

  // An executable takes the flags of rack start with two of its own, --base-dir and --watch, and
  // those of rack ctl and rack dashboard with --base-dir for --dir.
  // @decision .agents/decisions/261120_221450-watching-outside-files.md#on-command-or-as-files-change
  // @decision .agents/decisions/261124_055114-rack-dashboard.md#rack-dashboard
  const executable = await read("src/executable.ts");
  const listOf = (name: string) =>
    (new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(executable)?.[1] ?? "")
      .split(",")
      .map((flag) => flag.trim().replace(/^"|"$/g, ""))
      .filter(Boolean)
      .sort();
  expect(listedFlags("The command line of an executable")).toEqual(["--base-dir", "--watch"]);
  expect(listOf("START_FLAGS")).toEqual([...flagsOf("start"), "--base-dir", "--watch"].sort());
  expect(listOf("CTL_FLAGS")).toEqual(
    flagsOf("ctl")
      .map((flag) => (flag === "--dir" ? "--base-dir" : flag))
      .sort(),
  );
  expect(listOf("DASHBOARD_FLAGS")).toEqual(
    flagsOf("dashboard")
      .map((flag) => (flag === "--dir" ? "--base-dir" : flag))
      .sort(),
  );

  // The operations of rack ctl, which an executable's ctl shares, are in commands.ts.
  const shared = await read("src/commands.ts");
  const body = shared.slice(
    shared.indexOf("function ctlArgs"),
    shared.indexOf("default:", shared.indexOf("function ctlArgs")),
  );
  const operations = [...body.matchAll(/case "(\w+)":/g)].map((match) => match[1] ?? "").sort();
  const listedOperations = rows(section("Operations of rack ctl"), "| Operation | Runs |").map(
    ([cell = ""]) => /`rack ctl (\w+)/.exec(cell)?.[1] ?? "",
  );
  expect(listedOperations.sort()).toEqual(operations);
});

// @doc docs/reference/reports.md#the-log
test("every log entry that the reports reference lists is one that the rack writes", async () => {
  const reports = await read("docs/reference/reports.md");
  // A message with its variable parts as `<>`: `<device> swapped` in the reference, and
  // `${slot.name} swapped` in the code, both become `<> swapped`.
  const skeleton = (message: string) =>
    message.replace(/<[^>]+>|\$\{[^}]+\}/g, "<>").replace(/(<>)+/g, "<>");
  const code = (await sources()).join("\n");
  const written = new Set(
    [...code.matchAll(/(?:"(?:debug|info|warn|error)",\s*|message: )(`[^`]*`|"[^"]*")/g)].map(
      (match) => skeleton((match[1] ?? "").slice(1, -1)),
    ),
  );
  const listed = rows(reports, "| Message | Level | When | `data` |").flatMap(([cell = ""]) =>
    spans(cell),
  );
  expect(listed.length).toBeGreaterThan(10);
  expect(listed.filter((message) => !written.has(skeleton(message)))).toEqual([]);
});
