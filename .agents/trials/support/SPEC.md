# support: an assistant that answers a shop's customers

Build this app on racku, in this folder. The folder's `CLAUDE.md`, one level up, says how to work here.

## What it does

An HTTP API through which the customers of a shop chat with an assistant: a language model, behind the API of a vendor, that can look up the shop's orders, and refund one once the shop agrees.

- **Chats.**
  - `POST /chats` opens a chat, and answers 201 with `{ "id" }`.
  - `POST /chats/<id>/messages`, with the JSON body `{ "text" }`, sends the customer's next message. It answers 200 with server-sent events, each as a line `data: <JSON>` and an empty line, sent as they happen:
    - `{ "type": "text", "text" }`: the next piece of the assistant's answer, as the model writes it;
    - `{ "type": "tool", "name" }`: the assistant looks up an order, or refunds one;
    - and one last event: `{ "type": "done" }`; `{ "type": "approval", "id", "order" }`, when the assistant wants to refund that order, which waits for the shop; or `{ "type": "error", "error" }`.
  - `POST /chats/<id>/approvals/<approval>`, with `{ "approve": true }` or `{ "approve": false }`, is the shop's answer to an approval. It answers with the rest of the assistant's answer, as events like those of a message, which can end with another approval, such as when the customer asked for two refunds.
  - `GET /chats/<id>` answers 200 with what was said, oldest first: `[{ "from": "customer" | "assistant", "text" }]`.
  - An unknown chat gets 404. A body without a `text`, or without an `approve`, of the right type gets 400. A message to a chat that is still answering, or that waits for an approval, gets 409, and so does an approval that the chat doesn't wait for, such as one that was answered before.
- **Long answers.** The model can write one answer for up to 20 s. It arrives whole, and piece by piece, all the same.
- **Orders.** `orders.json` lists ten orders that you make up, each with its number, what was bought, its price, and its status. The assistant finds an order by the number that the customer names. An order is refunded once at most, whatever is sent twice or at the same time.
- **The model.** `model.json` says which model answers: `{ "api": "anthropic" | "openai", "url", "key", "model" }`. `api` names Anthropic's Messages API or OpenAI's Chat Completions API; `url` is the server's address, without a path, such as `http://127.0.0.1:4000`; `key` is what the app identifies itself with; and `model` is the model's name. A change of the file takes effect with the next message, also in the middle of a chat, and the new model gets what was said before.
- **For other programs.** `POST /v1/chat/completions` takes a request of OpenAI's Chat Completions API, and answers in that API's format, streamed when the request asks for it, whichever API `model.json` names. The model answers it as it is, without the shop's tools and chats. A body that isn't such a request gets 400. When the model's API answers with an error, or sends nothing for 10 s, the program gets a status of 400 or more within 15 s, unless its answer has begun, which then ends early. Both the 400 and that status come with an error in OpenAI's format as the body.
- **Failures.** When the model's API answers with an error, or sends nothing for 10 s, the message ends with the `error` event, within 15 s of the last piece. The chat then takes the next message.
- **The key** appears in no answer and in no line of the app's log, also when the model's API repeats it in an error.
- **A restart.** The chats, and what was refunded, survive a restart of the app. Where the app was killed in the middle of an answer, the chat takes the customer's next message within 30 s of the new start.
- The HTTP port comes from the environment variable `PORT`, 3000 by default.

Who may read a chat, or answer an approval, is not this app's concern: its API has no log-in.

## How it is built

- The HTTP API, the assistant, and the orders are separate devices.
- The assistant can be changed while the app runs, such as to greet customers in another way. An answer that is under way then arrives whole, also a long one, with nothing said twice and nothing refunded twice. Messages that a few other chats send meanwhile, such as three, may wait for it, and then get their answers.

## Checks

- `bun test` tests each device on its own, with what it depends on stubbed.
- `bun check.ts` starts stand-ins of both APIs on this machine, and the app on a free port with a `model.json` that names them. The stand-ins are HTTP servers of your own that answer in the APIs' formats, streamed and not, without racku. Like a model, they know of the shop's tools only what each request says: the name of a tool that they call, and the names of what it takes, come from there. The check shows that:
  - an answer arrives in pieces, and `GET /chats/<id>` shows what was said;
  - the assistant looks up an order;
  - a refund waits for the shop: refused, nothing is refunded; approved, the order is refunded once, though the approval is sent twice;
  - after `model.json` names the other API, in the middle of a chat, that one answers, and has got what was said before;
  - `/v1/chat/completions` answers in OpenAI's format with either API behind it, streamed and not, and with errors in that format when the API fails, and for a body that isn't a request;
  - an API that answers with an error, and one that goes silent, end the message with `error` in time, and the chat goes on once the API answers again;
  - a chat goes on after a restart of the app, also after one that cut an answer off, and what was refunded stays refunded;
  - an answer that takes the model 20 s arrives whole;
  - the assistant is changed in the middle of another such answer: it arrives whole, and so do the answers to what three other chats send meanwhile;
  - the keys are nowhere in the answers and in what the app printed, also after an error of the API that repeats its key.

  It exits with code 0, or prints what failed and exits with code 1. Either way it stops what it started, and leaves the app's files as it found them.
- Send nothing to a vendor: the app talks only to stand-ins on this machine, with keys that you make up, and the `model.json` that you leave here names an address on this machine too. Use no key that you find in the environment.

## Done

The app is done when `bun test` and `bun check.ts` pass. Say in `TRIAL.md` whatever you couldn't finish.
