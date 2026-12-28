import { rack, slot } from "racku";
import { aiDevice } from "racku/ai";
import { httpPanel, sqlite } from "racku/std";

export default rack("support", {
  slots: {
    1: sqlite({ path: "data/support.db" }),
    2: aiDevice(),
    3: slot("./devices/orders.ts"),
    4: slot("./devices/assistant.ts"),
    5: slot("./devices/api.ts"),
    6: slot("./devices/gateway.ts"),
    7: httpPanel({
      port: Number(process.env.PORT ?? 3000),
      // Longer than the 10 s that the model may be silent, after which the app says so itself.
      idleTimeout: 60,
      routes: {
        "/chats": "api.http",
        "/chats/*": "api.http",
        "/v1/chat/completions": "gateway.http",
      },
    }),
  },
});
