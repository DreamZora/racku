import { rackSwitch } from "racku/racks";
import { Http } from "racku/std";

/** The switch of the rack that has the site, which it offers to the racks that have the panels. */
export default rackSwitch({ model: "to-panels", needs: { web: Http, chat: Http } });
