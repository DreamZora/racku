/**
 * The dashboard's page in a browser, as an operator uses it: headless Chrome opens the URL that
 * `rack dashboard` prints, and sees the rack's devices and their states, and a crash as it
 * happens. The page runs Restart, Swap, Reload, Roll back, and Stop once their dialogs are
 * confirmed, and nothing for a dialog that is cancelled; it keeps a device's details within a
 * phone's screen, and shows nothing of the rack without the URL's fragment, or in another page's
 * frame. It shows the form of each device, and the process id of a `chassis` device's instance,
 * and of its stuck instances. The tests run where a browser is found; in CI, which has one on each
 * system, a missing browser fails them instead.
 *
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#tests
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#the-page
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#operations-from-the-page
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#who-can-use-the-dashboard
 * @decision .agents/decisions/261210_082430-chassis-form.md#observation
 * @decision .agents/decisions/261211_025602-chassis-details.md#observation
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type RackHandle, type RackSpec, type StartOptions, slot } from "racku";
import { resetSeams, setSeams } from "../src/chassis/entries.ts";
import {
  CUT_ERROR,
  CUT_RECORD,
  processGroupNote,
  shortHash,
} from "../src/dashboard/page/format.ts";
import {
  Cli,
  CONTROL_DIR,
  FIXTURES,
  type TempApp,
  tempApp,
  useControlDir,
  useRacks,
  waitFor,
} from "./fixtures/app.ts";
import {
  type Browser,
  browserForTests,
  LAUNCH_MS,
  launchBrowser,
  type Page,
} from "./fixtures/browser.ts";

/** The browser's executable; `undefined` skips the tests, outside CI only. */
const chrome = browserForTests();

const startRack = useRacks();
useControlDir();

// The racks in the test's process use the runtime directory of the dashboards that it starts.
let savedRuntime: string | undefined;
beforeAll(() => {
  savedRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = CONTROL_DIR;
});
afterAll(() => {
  if (savedRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = savedRuntime;
});

/**
 * How long the hook that launches the browser may take, in ms: the driver's bound on a launch,
 * twice, since a browser without its sandbox starts once more, and some time besides. bun:test
 * gives a hook 5 s, which a cold start of Chrome on a CI runner passed.
 */
const LAUNCH_HOOK_MS = 2 * LAUNCH_MS + 10_000;

/**
 * How long a hook that closes the browser, its tabs, the dashboards, and the apps may take, in
 * ms: past the 20 s that the driver's close() may wait for the browser and its profile.
 */
const CLOSE_HOOK_MS = 30_000;

const apps: TempApp[] = [];
const processes: Cli[] = [];
const pages: Page[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  await Promise.all(pages.splice(0).map((page) => page.close()));
  await Promise.all(servers.splice(0).map((server) => server.stop(true)));
  await Promise.all(processes.splice(0).map((cli) => cli.stop()));
  await Promise.all(apps.splice(0).map((app) => app.remove()));
  delete process.env.RACKU_TEST_HOLD_ENDED;
  resetSeams();
}, CLOSE_HOOK_MS);

/** A rack of two devices: the counter at U1, and a device three U high from U3 up. */
const SPEC = { slots: { 1: slot("./devices/counter.ts"), 3: slot("./devices/tall.ts") } };

/**
 * The rack of {@link SPEC} with the counter `chassis`, each of its instances in a child process
 * of its own, and the device three U high `sled`.
 */
const CHASSIS_SPEC = {
  slots: { 1: slot("./devices/counter.ts", { form: "chassis" }), 3: slot("./devices/tall.ts") },
};

/** The line that `rack dashboard` prints first. */
const URL_LINE = /^dashboard of .+ at (http:\/\/127\.0\.0\.1:(\d+)\/#token=[\w-]+)$/m;

/** How long a test may take: it starts a rack, a dashboard, and a tab, and waits on polls. */
const TEST_MS = 60_000;

/** How long the page may take to show a change, which it reads within a second or two. */
const SHOWN_MS = 15_000;

/**
 * How long a test watches a page that is to do nothing: past the first second, after which a page
 * that runs has asked the dashboard twice.
 */
const QUIET_MS = 1_500;

/** A new app of the fixture devices, which the test's end removes. */
async function fixtureApp(): Promise<TempApp> {
  const app = await tempApp(["connectors.ts", "devices"], FIXTURES);
  apps.push(app);
  return app;
}

/**
 * Starts a rack in an app, by default a new one, with its management endpoint and fault injection,
 * and `rack dashboard` for it.
 *
 * @param spec The rack's slots; {@link SPEC} by default.
 * @param options Start options beside those.
 * @param inApp The app; a new one by default.
 */
async function rackWithDashboard(
  spec: RackSpec = SPEC,
  options: StartOptions = {},
  inApp?: TempApp,
) {
  const app = inApp ?? (await fixtureApp());
  const { running } = await startRack(spec, {
    baseDir: app.dir,
    control: true,
    faultInjection: true,
    ...options,
  });
  const cli = new Cli(["dashboard", "--dir", app.dir], FIXTURES);
  processes.push(cli);
  const [, url = "", port = ""] = await cli.waitFor(URL_LINE);
  return { app, running, cli, url, origin: `http://127.0.0.1:${port}` };
}

/** The firmware that a device of the rack runs. */
function firmwareOf(running: RackHandle, name: string): string {
  const firmware = running.status().find((device) => device.name === name)?.firmware;
  if (typeof firmware !== "string") throw new Error(`${name} runs no firmware`);
  return firmware;
}

/** Edits the counter's file in the app, which its next build makes new firmware of. */
async function setCounterVersion(app: TempApp, version: string): Promise<void> {
  const path = "devices/counter.ts";
  const source = await app.read(path);
  const edited = source.replace(/const VERSION = "[^"]*";/, `const VERSION = "${version}";`);
  if (edited === source) throw new Error(`${path} has no VERSION line to edit`);
  await app.write(path, edited);
}

/** The lines in which `rack dashboard` prints the operations it forwarded, with their outcomes. */
function operationLines(stdout: string): string[] {
  return stdout.split("\n").filter((line) => /^(reload|swap|restart|rollback|stop)\b/.test(line));
}

/** Waits for the dialog that asks before an operation runs, and returns the text it shows. */
async function dialogText(page: Page): Promise<string> {
  await page.waitFor("document.querySelector('dialog.confirm-dialog')?.open === true");
  return page.evaluate<string>("document.querySelector('dialog.confirm-dialog').innerText");
}

/** Waits for the card of an operation that ended, and returns its outcome and its text. */
function outcomeCard(page: Page, op: string): Promise<{ outcome: string; text: string }> {
  return page.waitFor(
    `(() => {
      const card = document.querySelector('.op-card[data-op="${op}"]');
      return card === null ? null : { outcome: card.dataset.outcome, text: card.innerText };
    })()`,
    SHOWN_MS,
  );
}

describe.skipIf(chrome === undefined)("the dashboard's page in a browser", () => {
  let browser: Browser | undefined;
  beforeAll(async () => {
    browser = await launchBrowser(chrome);
  }, LAUNCH_HOOK_MS);
  afterAll(async () => {
    await browser?.close();
  }, CLOSE_HOOK_MS);

  async function newPage(): Promise<Page> {
    if (browser === undefined) throw new Error("the browser didn't start");
    const page = await browser.newPage();
    pages.push(page);
    return page;
  }

  // @doc docs/guides/managing.md#the-dashboard
  test(
    "shows the rack's devices, a crash as it happens, and runs a restart once it is confirmed",
    async () => {
      const { running, cli, url } = await rackWithDashboard();
      const page = await newPage();
      await page.navigate(url);

      // The token left the address bar for the tab's session storage.
      expect(
        await page.waitFor(
          "location.hash === '' && sessionStorage.getItem('racku-dashboard-token') !== null",
        ),
      ).toBe(true);

      // Both devices on the rack's front, online, and the page reading the rack.
      await page.waitFor("document.querySelectorAll('button[data-device]').length === 2", SHOWN_MS);
      await page.waitFor(
        "[...document.querySelectorAll('button[data-device]')].every((block) => block.dataset.state === 'online')",
        SHOWN_MS,
      );
      const blocks = await page.evaluate<string[]>(
        "[...document.querySelectorAll('button[data-device]')].map((block) => block.dataset.device)",
      );
      expect(blocks.toSorted()).toEqual(["counter", "tall"]);
      await page.waitFor(
        "document.querySelector('.connection')?.dataset.state === 'live'",
        SHOWN_MS,
      );

      // A crash shows in the events, and in the device's crashes.
      await page.click('button[data-device="counter"]');
      await running.injectFault("counter", "crash");
      await page.waitFor(
        "document.querySelector('.event-list li[data-type=\"fault\"]') !== null",
        SHOWN_MS,
      );
      await page.waitFor(
        "document.querySelector('[data-field=\"crashes\"] dd')?.textContent === '1'",
        SHOWN_MS,
      );
      await page.waitFor(
        "document.querySelector('button[data-device=\"counter\"]')?.dataset.state === 'online'",
        SHOWN_MS,
      );

      // Restart asks first: nothing runs until the dialog is confirmed.
      await page.click('button[data-op="restart"]');
      await page.waitFor("document.querySelector('dialog.confirm-dialog')?.open === true");
      expect(running.history("counter")).toEqual([]);
      await page.click("dialog.confirm-dialog [data-confirm]");
      await page.waitFor("document.querySelector('.op-card')?.dataset.outcome === 'ok'", SHOWN_MS);
      expect(running.history("counter")[0]).toEqual(
        expect.objectContaining({ cause: "restart", mode: "restart", ok: true }),
      );
      await page.waitFor(
        "document.querySelectorAll('.history-panel tr[data-seq]').length > 0",
        SHOWN_MS,
      );
      expect(cli.stdout).toContain("restart counter: ok");

      // No exception, CSP violation, failed request, or console call along the way.
      expect(page.messages).toEqual([]);
    },
    TEST_MS,
  );

  // @doc docs/guides/managing.md#the-dashboard
  test(
    "swaps a device, reloads the rack, and rolls the device back to its known-good firmware, each once confirmed, and Cancel sends nothing",
    async () => {
      const { app, running, cli, url } = await rackWithDashboard();
      const page = await newPage();
      await page.navigate(url);
      // The dialogs name what the dashboard watches, once the page knows it.
      await page.waitFor(
        `document.querySelector('[data-target]')?.textContent === ${JSON.stringify(app.dir)}`,
        SHOWN_MS,
      );
      await page.click('button[data-device="counter"]', SHOWN_MS);
      const first = firmwareOf(running, "counter");
      const source = running.status().find((device) => device.name === "counter")?.source;

      // Swap builds the device's own file again, which the test edits first.
      await setCounterVersion(app, "v2");
      await page.click('.device-head button[data-op="swap"]');
      const swap = await dialogText(page);
      expect(swap).toContain("Swap counter");
      expect(swap).toContain(`from its file, ${source}`);
      // Cancel closes the dialog, and sends nothing.
      await page.click("dialog.confirm-dialog button.cancel");
      await page.waitFor("document.querySelector('dialog.confirm-dialog')?.open === false");
      expect(await page.evaluate("document.querySelector('.op-card') === null")).toBe(true);
      expect(firmwareOf(running, "counter")).toBe(first);
      expect(running.history()).toEqual([]);
      await page.click('.device-head button[data-op="swap"]');
      await dialogText(page);
      await page.click("dialog.confirm-dialog [data-confirm]");
      const swapped = await outcomeCard(page, "swap");
      expect(swapped.outcome).toBe("ok");
      expect(swapped.text).toContain("Swap counter: the new build runs");
      const second = firmwareOf(running, "counter");
      expect(second).not.toBe(first);
      expect(running.history("counter")[0]).toEqual(
        expect.objectContaining({ cause: "swap", from: first, to: second, ok: true }),
      );

      // Reload rebuilds every device's firmware, and replaces the one whose file changed.
      await setCounterVersion(app, "v3");
      await page.click('.rack-ops button[data-op="reload"]');
      const reload = await dialogText(page);
      expect(reload).toContain("Reload the rack");
      expect(reload).toContain(`every device of the rack of ${app.dir}`);
      await page.click("dialog.confirm-dialog [data-confirm]");
      const reloaded = await outcomeCard(page, "reload");
      expect(reloaded.outcome).toBe("ok");
      expect(reloaded.text).toContain("Reload the rack: replaced 1 device");
      expect(reloaded.text).toContain("counter: hot");
      const third = firmwareOf(running, "counter");
      expect([first, second]).not.toContain(third);
      expect(running.history("counter")[0]).toEqual(
        expect.objectContaining({ cause: "reload", from: second, to: third, ok: true }),
      );
      expect(running.history("tall")).toEqual([]);

      // Roll back also offers the firmware that the page's history names, which the page reads
      // every second: with the known-good one alone, the dialog would show no choices.
      await page.waitFor(
        "document.querySelectorAll('.history-panel tbody tr[data-seq]').length === 2",
        SHOWN_MS,
      );
      // It offers the known-good firmware first: the first one, since the swap and the reload are
      // still on probation. Without `to`, rollback() would go to the second.
      await page.click('.device-head button[data-op="rollback"]');
      const rollback = await dialogText(page);
      expect(rollback).toContain("Roll back counter");
      expect(
        await page.evaluate(
          "document.querySelector('dialog.confirm-dialog .choice-label').textContent",
        ),
      ).toBe(`Its known-good firmware, ${shortHash(first)}`);
      await page.click('dialog.confirm-dialog input[data-choice="0"]');
      await page.click("dialog.confirm-dialog [data-confirm]");
      const rolledBack = await outcomeCard(page, "rollback");
      expect(rolledBack.outcome).toBe("ok");
      expect(firmwareOf(running, "counter")).toBe(first);
      expect(running.history("counter")[0]).toEqual(
        expect.objectContaining({ cause: "rollback", from: third, to: first, ok: true }),
      );

      // The dashboard forwarded these three, with the known-good hash as `to`, and nothing for
      // the dialog that was cancelled.
      expect(operationLines(cli.stdout)).toEqual([
        "swap counter: ok",
        "reload: ok",
        `rollback counter {"to":"${first}"}: ok`,
      ]);
      // The page's history lists the three updates, newest first.
      await page.waitFor(
        "document.querySelectorAll('.history-panel tbody tr[data-seq]').length === 3",
        SHOWN_MS,
      );
      expect(
        await page.evaluate(
          "[...document.querySelectorAll('.history-panel tbody tr[data-seq]')].map((row) => row.children[3].textContent)",
        ),
      ).toEqual(["rollback", "reload", "swap"]);
      expect(page.messages).toEqual([]);
    },
    TEST_MS,
  );

  // @doc docs/guides/managing.md#the-dashboard
  test(
    "stops the rack once confirmed, in a dialog that names its base directory, and then shows that the rack doesn't answer",
    async () => {
      const { app, running, cli, url } = await rackWithDashboard();
      const page = await newPage();
      await page.navigate(url);
      await page.waitFor(
        `document.querySelector('[data-target]')?.textContent === ${JSON.stringify(app.dir)}`,
        SHOWN_MS,
      );
      await page.waitFor(
        "document.querySelector('.connection')?.dataset.state === 'live'",
        SHOWN_MS,
      );

      // Stop's dialog names the base directory, and says what stopping means.
      await page.click('.rack-ops button[data-op="stop"]');
      const stop = await dialogText(page);
      expect(stop).toContain(`Stop the rack of ${app.dir}.`);
      expect(stop).toContain("The rack shuts down");
      expect(stop).toContain("The dashboard can't start it again.");
      // Cancel closes the dialog, and sends nothing: the rack runs on.
      await page.click("dialog.confirm-dialog button.cancel");
      await page.waitFor("document.querySelector('dialog.confirm-dialog')?.open === false");
      expect(await page.evaluate("document.querySelector('.op-card') === null")).toBe(true);
      expect(running.status()).toHaveLength(2);

      await page.click('.rack-ops button[data-op="stop"]');
      await dialogText(page);
      await page.click("dialog.confirm-dialog [data-confirm]");
      const stopped = await outcomeCard(page, "stop");
      expect(stopped.outcome).toBe("ok");
      expect(stopped.text).toContain("The rack is shutting down");
      // The rack stops after its answer, and then reports no device.
      await waitFor(() => running.status().length === 0, SHOWN_MS);
      expect(operationLines(cli.stdout)).toEqual(["stop: ok"]);

      // The page says since when the rack doesn't answer, and why, and dims the last data. A read
      // that comes between the endpoint's close and the removal of its socket or control file
      // can't connect, and gives another reason; the next read names the base directory.
      await page.waitFor(
        "document.querySelector('.connection')?.dataset.state === 'down'",
        SHOWN_MS,
      );
      const banner = await page.waitFor<string>(
        `(() => {
          const text = document.querySelector('.banner:not([hidden])')?.innerText ?? '';
          return text.includes(${JSON.stringify(`no running rack has the base directory ${app.dir}`)}) && text;
        })()`,
        SHOWN_MS,
      );
      expect(banner).toContain("No answer from the rack since");
      expect(
        await page.evaluate("document.querySelector('.front-panel').classList.contains('stale')"),
      ).toBe(true);
      await cli.waitFor(/^the rack doesn't answer: /m);
      // Chrome logs each read that the dashboard has answered with 502 since; the page itself
      // reports nothing.
      const failedReads = (message: (typeof page.messages)[number]) =>
        message.kind === "log" &&
        message.source === "network" &&
        message.text.includes("status of 502") &&
        message.url?.includes("/api/v1/") === true;
      expect(page.messages.filter((message) => !failedReads(message))).toEqual([]);
    },
    TEST_MS,
  );

  /** Whether each of the page's operations is disabled: Reload, Stop, and a device's Swap and Restart. */
  const DISABLED =
    "['reload', 'stop', 'swap', 'restart'].map((op) => document.querySelector('button[data-op=\"' + op + '\"]').disabled)";

  // An error answered to status with HTTP 200 is the rack's answer, which leaves the page its data
  // and its operations; the HTTP 500 of an endpoint that failed to answer, which the dashboard
  // passes on in a 502, isn't.
  // @doc docs/guides/managing.md#the-dashboard
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-dashboard
  test(
    "keeps its data and its operations while the rack answers status with an error, and disables them for an HTTP 500",
    async () => {
      const device = {
        name: "cache",
        model: "memkv",
        u: 1,
        height: 1,
        state: "online",
        firmware: "aaaa1111",
        source: "/srv/shop/devices/cache.ts",
        inFlight: 0,
        crashes: 0,
        knownGood: "aaaa1111",
        watchdogs: [],
        stuck: [],
        listeners: [],
      };
      let status: "value" | "error" | "500" = "value";
      const endpoint = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const op = new URL(request.url).pathname.slice("/v1/".length);
          if (op === "metrics") {
            return Response.json({
              ok: true,
              value: { devices: [], outside: { ports: {}, unrouted: 0 } },
            });
          }
          if (op !== "status") return Response.json({ ok: true, value: [] });
          if (status === "error") {
            return Response.json({
              ok: false,
              error: { code: "RACK_DEVICE_FAULT", message: "status failed" },
            });
          }
          if (status === "500") {
            return Response.json(
              {
                ok: false,
                error: { code: "RACK_INVALID_OUTPUT", message: "the endpoint failed to answer" },
              },
              { status: 500 },
            );
          }
          return Response.json({ ok: true, value: [device] });
        },
      });
      servers.push(endpoint);
      const cli = new Cli(["dashboard", "--url", endpoint.url.origin], FIXTURES, {
        RACK_CONTROL_TOKEN: "r".repeat(43),
      });
      processes.push(cli);
      const [, url = ""] = await cli.waitFor(URL_LINE);
      const page = await newPage();
      await page.navigate(url);
      await page.waitFor(
        "document.querySelector('.connection')?.dataset.state === 'live'",
        SHOWN_MS,
      );

      status = "error";
      await page.waitFor(
        "document.querySelector('.connection')?.dataset.state === 'answering'",
        SHOWN_MS,
      );
      const banner = await page.evaluate<string>("document.querySelector('.banner').innerText");
      expect(banner).toContain("The rack answers without its state since");
      expect(banner).toContain("RACK_DEVICE_FAULT: status failed");
      // The last data stays, undimmed, and so do Reload, Stop, and the device's operations.
      expect(
        await page.evaluate(
          "[...document.querySelectorAll('button[data-device]')].map((block) => block.dataset.device)",
        ),
      ).toEqual(["cache"]);
      expect(await page.evaluate("document.querySelector('.front-panel.stale') === null")).toBe(
        true,
      );
      await page.click('button[data-device="cache"]');
      await page.waitFor("document.querySelector('button[data-op=\"swap\"]') !== null", SHOWN_MS);
      expect(await page.evaluate(DISABLED)).toEqual([false, false, false, false]);
      expect(page.messages).toEqual([]);

      status = "500";
      await page.waitFor(
        "document.querySelector('.connection')?.dataset.state === 'down'",
        SHOWN_MS,
      );
      expect(await page.evaluate<string>("document.querySelector('.banner').innerText")).toContain(
        "the rack answered 500 Internal Server Error: RACK_INVALID_OUTPUT: the endpoint failed to answer",
      );
      expect(await page.evaluate(DISABLED)).toEqual([true, true, true, true]);
    },
    TEST_MS,
  );

  // @doc docs/guides/managing.md#the-dashboard
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-dashboard
  // @decision .agents/decisions/261211_073412-device-log-data.md#impact
  test(
    "marks an error that the rack cut, in a device's details, its updates, and the history, and a record of the feed whose data it cut",
    async () => {
      const cut = {
        code: "RACK_SWAP_REJECTED",
        message: "the start of a long message…",
        cut: true,
      };
      const whole = { code: "RACK_HOOK_FAILED", message: "activate failed" };
      const device = {
        name: "cache",
        model: "memkv",
        u: 1,
        height: 1,
        state: "degraded",
        firmware: "aaaa1111",
        source: "/srv/shop/devices/cache.ts",
        inFlight: 0,
        crashes: 0,
        knownGood: "aaaa1111",
        watchdogs: [],
        stuck: [],
        listeners: [],
        error: cut,
      };
      const update = { device: "cache", mode: "hot", cause: "swap", ok: false, time: Date.now() };
      // Newest first: the update whose error the rack cut, and one whose error it kept whole.
      const history = [
        { ...update, seq: 2, from: "aaaa1111", to: "cccc3333", error: cut },
        { ...update, seq: 1, from: "aaaa1111", to: "bbbb2222", error: whole },
      ];
      // A device's log entry whose data the rack cut in the device's thread, and one whole.
      const entry = { type: "log", level: "info", device: "cache", time: Date.now() };
      const records = [
        { ...entry, seq: 1, message: "logged too much", cut: true },
        { ...entry, seq: 2, message: "logged a little", data: { a: 1 } },
      ];
      const endpoint = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const op = new URL(request.url).pathname.slice("/v1/".length);
          if (op === "metrics") {
            return Response.json({
              ok: true,
              value: { devices: [], outside: { ports: {}, unrouted: 0 } },
            });
          }
          if (op === "status") return Response.json({ ok: true, value: [device] });
          if (op === "history") return Response.json({ ok: true, value: history });
          if (op === "events") return Response.json({ ok: true, value: records });
          return Response.json({ ok: true, value: [] });
        },
      });
      servers.push(endpoint);
      const cli = new Cli(["dashboard", "--url", endpoint.url.origin], FIXTURES, {
        RACK_CONTROL_TOKEN: "r".repeat(43),
      });
      processes.push(cli);
      const [, url = ""] = await cli.waitFor(URL_LINE);
      const page = await newPage();
      await page.navigate(url);
      /** The title of the cut mark in what `scope` selects, or `null` without a mark. */
      const markOf = (scope: string) =>
        page.evaluate<string | null>(
          `document.querySelector(${JSON.stringify(`${scope} .mark.cut`)})?.title ?? null`,
        );
      const rows = ".history-panel tbody tr[data-seq";
      await page.waitFor(
        `document.querySelectorAll(${JSON.stringify(`${rows}]`)}).length === 2`,
        SHOWN_MS,
      );
      expect(await markOf(`${rows}="2"]`)).toBe(CUT_ERROR);
      expect(await markOf(`${rows}="1"]`)).toBeNull();
      await page.click('button[data-device="cache"]');
      const details = '.device-view [data-field="error"] dd';
      await page.waitFor(
        `document.querySelector(${JSON.stringify(`${details} .error-text`)}) !== null`,
        SHOWN_MS,
      );
      expect(await markOf(details)).toBe(CUT_ERROR);
      const updates = ".device-view .history-table tbody tr[data-seq";
      expect(await markOf(`${updates}="2"]`)).toBe(CUT_ERROR);
      expect(await markOf(`${updates}="1"]`)).toBeNull();
      const events = ".event-list li[data-seq";
      await page.waitFor(
        `document.querySelectorAll(${JSON.stringify(`${events}]`)}).length === 2`,
        SHOWN_MS,
      );
      expect(await markOf(`${events}="1"]`)).toBe(CUT_RECORD);
      expect(await markOf(`${events}="2"]`)).toBeNull();
      expect(page.messages).toEqual([]);
    },
    TEST_MS,
  );

  /**
   * The text of a field of the selected device's details, or `null` without the field, in
   * parentheses, so that a comparison after it compares the text.
   */
  const fieldText = (id: string) =>
    `(document.querySelector('.device-view [data-field="${id}"] dd')?.textContent ?? null)`;

  /** The cells of the first row of a part of the selected device's details, by its title, as text. */
  const firstRow = (title: string) =>
    `(() => {
      const part = [...document.querySelectorAll('.device-view .part')].find(
        (each) => each.querySelector('h3')?.textContent === ${JSON.stringify(title)},
      );
      const row = part?.querySelector('tbody tr');
      return row ? [...row.children].map((cell) => cell.textContent) : null;
    })()`;

  // @doc docs/guides/managing.md#the-dashboard
  // @decision .agents/decisions/261210_082430-chassis-form.md#observation
  // @decision .agents/decisions/261211_025602-chassis-details.md#observation
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-log
  test(
    "gives each device's form in its details, and the process id of a chassis device's instance, which a restart from the page changes",
    async () => {
      const { running, cli, url } = await rackWithDashboard(CHASSIS_SPEC);
      const pidOf = () => running.status().find((device) => device.name === "counter")?.pid;
      const first = pidOf();
      if (first === undefined) throw new Error("the chassis counter reports no process id");
      const page = await newPage();
      await page.navigate(url);

      // The chassis device's details give its form, and the process id of its instance's child,
      // whose tooltip names its process group.
      await page.click('button[data-device="counter"]', SHOWN_MS);
      await page.waitFor(`${fieldText("pid")} === ${JSON.stringify(String(first))}`, SHOWN_MS);
      expect(
        await page.evaluate(
          `["form", "pid"].map((id) => [...document.querySelectorAll(\`.device-view [data-field="\${id}"] > *\`)].map((part) => part.textContent))`,
        ),
      ).toEqual([
        ["Form", "chassis, each instance in a child process of its own"],
        ["Process id", String(first)],
      ]);
      expect(
        await page.evaluate(
          "document.querySelector('.device-view [data-field=\"pid\"] dd span').title",
        ),
      ).toBe(processGroupNote(first));
      // The events tell the child's start, with its process id: the record of a device's log
      // entry names its file until its first boot answers, as the rack's log does. The device's
      // column cuts such a path, and its tooltip holds it whole.
      const started = (pid: number) =>
        `(() => {
          const item = [...document.querySelectorAll('.event-list li')].find(
            (each) => each.querySelector('.event-summary')?.textContent === ${JSON.stringify(`process ${pid} started`)},
          );
          const device = item?.querySelector('.event-device');
          return item && [device.textContent, device.title, item.querySelector('.data').textContent];
        })()`;
      const [named, title, data] = await page.waitFor<string[]>(started(first), SHOWN_MS);
      expect(named).toEndWith("counter.ts");
      expect(title).toBe(named);
      expect(data).toBe(JSON.stringify({ pid: first }));

      // A restart from the page starts a new instance in a new child, whose id the page shows.
      await page.click('.device-head button[data-op="restart"]');
      await dialogText(page);
      await page.click("dialog.confirm-dialog [data-confirm]");
      expect((await outcomeCard(page, "restart")).outcome).toBe("ok");
      const second = pidOf();
      if (second === undefined) throw new Error("the restarted counter reports no process id");
      expect(second).not.toBe(first);
      await page.waitFor(`${fieldText("pid")} === ${JSON.stringify(String(second))}`, SHOWN_MS);
      expect(await page.waitFor(started(second), SHOWN_MS)).toEqual([
        "counter",
        "counter",
        JSON.stringify({ pid: second }),
      ]);

      // The sled device's details give its form, and no process id.
      await page.click('button[data-device="tall"]');
      await page.waitFor(
        `${fieldText("form")} === "sled, each instance in a Worker of the rack's process"`,
        SHOWN_MS,
      );
      expect(await page.evaluate(fieldText("pid"))).toBeNull();
      expect(operationLines(cli.stdout)).toEqual(["restart counter: ok"]);
      expect(page.messages).toEqual([]);
    },
    TEST_MS,
  );

  // The fixture bridge holds back the report that its child's group has ended while the file
  // that its variable names exists, so that the instance that crashes is stuck past hookTimeout,
  // and its slot faults instead of resetting. A child's start counts toward hookTimeout, which
  // leaves a slow runner time for it.
  // @doc docs/guides/managing.md#the-dashboard
  // @decision .agents/decisions/261211_025602-chassis-details.md#observation
  // @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
  test(
    "shows a stuck instance of a chassis device with its process id while the faulted slot has none, and the new instance's once a restart from the page starts the device again",
    async () => {
      const app = await fixtureApp();
      const held = join(app.dir, "held");
      await Bun.write(held, "held");
      process.env.RACKU_TEST_HOLD_ENDED = held;
      setSeams({ bridgeUrl: pathToFileURL(join(FIXTURES, "chassis", "bridge.ts")).href });
      let started: Awaited<ReturnType<typeof rackWithDashboard>>;
      try {
        started = await rackWithDashboard(CHASSIS_SPEC, { hookTimeout: 5_000 }, app);
      } finally {
        // The bridges of later instances hold nothing back.
        delete process.env.RACKU_TEST_HOLD_ENDED;
      }
      const { running, cli, url } = started;
      const counter = () => running.status().find((device) => device.name === "counter");
      const first = counter()?.pid;
      const firmware = counter()?.firmware;
      if (first === undefined || typeof firmware !== "string") {
        throw new Error("the chassis counter reports no process id or firmware");
      }
      const page = await newPage();
      await page.navigate(url);
      await page.click('button[data-device="counter"]', SHOWN_MS);
      await page.waitFor(`${fieldText("pid")} === ${JSON.stringify(String(first))}`, SHOWN_MS);
      expect(await page.evaluate(firstRow("Stuck instances"))).toBeNull();

      await running.injectFault("counter", "crash");
      await waitFor(() => counter()?.state === "faulted", SHOWN_MS);
      expect(counter()?.stuck).toEqual([
        { firmware, pid: first, since: expect.any(Number), listeners: [] },
      ]);
      // The faulted slot has no instance, and the stuck one keeps its process id, in its row.
      await page.waitFor(
        `${fieldText("pid")} === "none, while no instance is installed"`,
        SHOWN_MS,
      );
      expect(await page.waitFor(firstRow("Stuck instances"), SHOWN_MS)).toEqual([
        shortHash(firmware),
        String(first),
        expect.stringMatching(/ ago$/),
        "none",
      ]);
      expect(
        await page.evaluate(
          `[...document.querySelectorAll('.device-view .part')].find((each) => each.querySelector('h3')?.textContent === 'Stuck instances').querySelector('tbody td.mono').title`,
        ),
      ).toBe(processGroupNote(first));
      expect(
        await page.evaluate(
          "document.querySelector('button[data-device=\"counter\"]').dataset.state",
        ),
      ).toBe("faulted");

      // Once the stuck process's group has ended, a restart from the page starts the device
      // again, in a new child, whose id the page shows.
      await rm(held);
      await waitFor(() => counter()?.stuck.length === 0, SHOWN_MS);
      await page.waitFor(
        `[...document.querySelectorAll('.device-view .part')].find((each) => each.querySelector('h3')?.textContent === 'Stuck instances')?.querySelector('.empty-note') != null`,
        SHOWN_MS,
      );
      await page.click('.device-head button[data-op="restart"]');
      await dialogText(page);
      await page.click("dialog.confirm-dialog [data-confirm]");
      expect((await outcomeCard(page, "restart")).outcome).toBe("ok");
      const second = counter()?.pid;
      expect(second).toBeGreaterThan(0);
      expect(second).not.toBe(first);
      await page.waitFor(`${fieldText("pid")} === ${JSON.stringify(String(second))}`, SHOWN_MS);
      expect(operationLines(cli.stdout)).toEqual(["restart counter: ok"]);
      expect(page.messages).toEqual([]);
    },
    TEST_MS,
  );

  test(
    "keeps a device's details within the screen's width on a phone 320 px wide",
    async () => {
      const { url } = await rackWithDashboard();
      const page = await newPage();
      // A phone's screen, whose browser applies the page's viewport tag.
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 320,
        height: 640,
        deviceScaleFactor: 1,
        mobile: true,
      });
      await page.navigate(url);
      await page.click('button[data-device="counter"]', SHOWN_MS);
      // The details with their parts, such as the watchdogs and listeners, and the counters.
      await page.waitFor(
        "document.querySelectorAll('.device-body .parts .part').length > 0 && document.querySelector('.counters table') !== null",
        SHOWN_MS,
      );
      expect(await page.evaluate("document.documentElement.clientWidth")).toBe(320);
      // Nothing in the details is wider than their panel, and nothing makes the page wider than
      // the screen; a wide table scrolls within itself.
      expect(
        await page.evaluate(
          "(() => { const panel = document.querySelector('.details-panel'); return panel.scrollWidth - panel.clientWidth; })()",
        ),
      ).toBe(0);
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(320);
      expect(page.messages).toEqual([]);
    },
    TEST_MS,
  );

  // The events' device filter lists the names of the records, and the record of a chassis
  // device's start, before its first boot answers, names the device's file by its path, which
  // runs wider than a phone's screen.
  // @decision .agents/decisions/261124_055114-rack-dashboard.md#the-page
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-log
  test(
    "keeps the page within the screen's width on a phone 320 px wide while its events name a chassis device's file",
    async () => {
      const { url } = await rackWithDashboard(CHASSIS_SPEC);
      const page = await newPage();
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 320,
        height: 640,
        deviceScaleFactor: 1,
        mobile: true,
      });
      await page.navigate(url);
      await page.waitFor(
        "[...document.querySelectorAll('select[data-filter=\"device\"] option')].some((option) => option.value.endsWith('counter.ts'))",
        SHOWN_MS,
      );
      const widths = "[document.documentElement.clientWidth, document.documentElement.scrollWidth]";
      expect(await page.evaluate(widths)).toEqual([320, 320]);
      // So do the chassis device's details, with its form and its process id.
      await page.click('button[data-device="counter"]', SHOWN_MS);
      await page.waitFor(`${fieldText("pid")} !== null`, SHOWN_MS);
      expect(await page.evaluate(widths)).toEqual([320, 320]);
      expect(page.messages).toEqual([]);
    },
    TEST_MS,
  );

  // @doc docs/guides/managing.md#the-dashboard
  test(
    "shows nothing of the rack without the URL's fragment, and sends it no request",
    async () => {
      const { origin } = await rackWithDashboard();
      const page = await newPage();
      await page.navigate(`${origin}/`);
      await page.waitFor("document.querySelector('[data-gate=\"no-token\"]') !== null", SHOWN_MS);
      expect(await page.evaluate("document.querySelectorAll('button[data-device]').length")).toBe(
        0,
      );
      expect(
        await page.evaluate(
          "performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/api/')).length",
        ),
      ).toBe(0);
      expect(page.messages).toEqual([]);
    },
    TEST_MS,
  );

  // @decision .agents/decisions/261124_055114-rack-dashboard.md#who-can-use-the-dashboard
  test(
    "shows nothing in another page's frame, even with the URL's fragment, and takes no token or asks anything there",
    async () => {
      const { url, origin } = await rackWithDashboard();
      // Another origin of 127.0.0.1, on a port of its own, frames the URL that the dashboard
      // printed. The page's check is the same for any page that frames it; one of the same site
      // keeps the frame in the page's process, where the driver reaches it.
      const site = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          new Response(
            `<!doctype html><title>another site</title><iframe src="${url}" onload="window.framed = true"></iframe>`,
            { headers: { "content-type": "text/html" } },
          ),
      });
      servers.push(site);
      const page = await newPage();
      await page.navigate(`http://127.0.0.1:${site.port}/`);
      await page.waitFor("window.framed === true", SHOWN_MS);
      const frame = (await page.frames()).find((each) => each.url.startsWith(`${origin}/`));
      if (frame === undefined) throw new Error(`no frame of ${origin} in the page`);
      // A page that started would draw at once, move the token to its storage, and ask the
      // dashboard every second.
      await Bun.sleep(QUIET_MS);
      expect(
        await page.evaluateInFrame(
          frame.id,
          `(() => {
            const loaded = performance.getEntriesByType('resource');
            return {
              top: window.top === window.self,
              hash: location.hash,
              script: loaded.some((entry) => entry.initiatorType === 'script'),
              app: document.getElementById('app')?.childElementCount,
              token: sessionStorage.getItem('racku-dashboard-token'),
              stored: sessionStorage.length,
              asked: loaded.filter((entry) => new URL(entry.name).pathname.startsWith('/api/')).length,
            };
          })()`,
        ),
      ).toEqual({
        top: false,
        // The frame holds the token in its URL, and loaded the page's script, which did nothing.
        hash: url.slice(url.indexOf("#")),
        script: true,
        app: 0,
        token: null,
        stored: 0,
        asked: 0,
      });
      expect(page.messages).toEqual([]);
    },
    TEST_MS,
  );
});
