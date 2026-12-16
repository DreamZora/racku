/**
 * The module that a `chassis` instance's child runs under `bun`: the chassis host, which runs the
 * device in a Worker with racku's Worker host, and names racku's build under `bun`. The bridge
 * starts it with `--no-env-file` and an empty `--config`, so that neither the `.env` nor the
 * `bunfig.toml` of the rack's working directory reaches the child; it needs no argument.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 * @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 * @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
 */
import { runChassisHost } from "./host.ts";
import { bunBuild } from "./wire.ts";

runChassisHost({ workerUrl: new URL("../worker.ts", import.meta.url).href, build: bunBuild() });
