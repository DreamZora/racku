import { uplink } from "racku/racks";
import { Http } from "racku/std";

/** The site, for the panel of another rack. */
export default uplink({ model: "site", provides: { web: Http, chat: Http } });
