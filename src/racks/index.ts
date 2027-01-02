/**
 * Entry point `racku/racks`: the two devices that connect racks. A switch offers ports of its rack to
 * other racks, and an uplink provides them in another one. The runtime doesn't import it.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#where-it-lives
 */
export { rackSwitch, type SwitchSpec } from "./switch.ts";
export { Uplink, type UplinkSpec, uplink } from "./uplink.ts";
