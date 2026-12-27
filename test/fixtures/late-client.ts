/**
 * A client that opens a TLS connection to 127.0.0.1:<port>, prints `connected`, and sends nothing on
 * it. <ms> after it reads something from its standard input, it asks for `/who`, and prints the
 * answer once the connection has closed. So a test can block its own thread meanwhile.
 *
 * Run as `bun late-client.ts <port> <ms>`.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#tests
 */
import { connect } from "node:tls";

const [port, ms] = process.argv.slice(2).map(Number) as [number, number];
let answer = "";
const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
  console.log("connected");
  process.stdin.once("data", () => {
    setTimeout(() => socket.write("GET /who HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"), ms);
  });
});
socket.on("data", (chunk: Buffer) => {
  answer += chunk.toString();
});
socket.on("error", () => {});
socket.on("close", () => {
  console.log(answer);
  process.exit(0);
});
