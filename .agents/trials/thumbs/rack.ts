import { rack, slot } from "racku";
import { httpPanel } from "racku/std";

export default rack("thumbs", {
  slots: {
    1: slot("./devices/tally.ts"),
    // In a process of its own: the library can crash, or never return.
    2: slot("./devices/library.ts", { form: "chassis" }),
    3: slot("./devices/api.ts"),
    4: httpPanel({
      port: Number(process.env.PORT ?? 3000),
      maxBodySize: 64 * 1024 * 1024,
      routes: { "/thumbnails": "api.http", "/stats": "api.http" },
    }),
  },
});
