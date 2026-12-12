/**
 * A child with Bun's IPC channel, for the test of how a chassis relay takes the errors of
 * `send()`: it says that it is ready, and exits when its channel closes or when it is asked to.
 * It isn't a device.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 */
process.on("message", (message) => {
  if (message === "exit") process.exit(0);
});
process.on("disconnect", () => process.exit(0));
process.send?.("ready");
