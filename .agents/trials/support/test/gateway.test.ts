import { expect, test } from "bun:test";
import { bench } from "racku/bench";
import { ai, baseDir, file, text } from "./_stubs.ts";

test("gateway answers in Chat Completions' format, whole and streamed, and its errors too", async () => {
  using base = baseDir();
  await using gateway = await bench(file("gateway"), {
    baseDir: base.dir,
    needs: {
      ai: ai(({ request }) =>
        request.messages[0].content[0].text === "fail"
          ? [{ type: "error", error: { message: "the key sk-test is wrong", type: "authentication" } }]
          : text("Hello"),
      ),
    },
  });
  const post = async (body: unknown) => {
    const answer = await gateway.call<any>("http", "handle", {
      method: "POST",
      url: "http://localhost/v1/chat/completions",
      headers: [["content-type", "application/json"]],
      params: {},
      body: new TextEncoder().encode(JSON.stringify(body)),
    });
    return { status: answer.status, text: await new Response(answer.body).text() };
  };
  const messages = [{ role: "user", content: "hi" }];

  const whole = await post({ messages });
  expect(JSON.parse(whole.text).choices[0].message.content).toBe("Hello");
  const streamed = await post({ messages, stream: true });
  expect(streamed.text).toContain('"content":"Hello"');
  expect(streamed.text).toEndWith("data: [DONE]\n\n");
  const bad = await post({ messages: "hi" });
  expect(bad.status).toBe(400);
  expect(JSON.parse(bad.text).error.type).toBe("invalid_request_error");
  const failed = await post({ messages: [{ role: "user", content: "fail" }], stream: true });
  expect(failed.status).toBe(401);
  expect(failed.text).not.toContain("sk-test");
});
