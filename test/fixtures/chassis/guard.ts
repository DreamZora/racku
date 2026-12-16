/**
 * What keeps the fixtures of the `chassis` tests from ending the test runner's own process: a
 * fixture that aborts refuses to, by throwing, when it runs in the process whose id `app.ts` puts
 * in `RACKU_TEST_RUNNER_PID`, as it would if a test mounted it as `sled`. In a `chassis` child, the
 * process is the child's own.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#tests
 */

/** Whether the code runs in the test runner's own process, where it must not abort. */
export function inTestRunner(): boolean {
  return String(process.pid) === process.env.RACKU_TEST_RUNNER_PID;
}

/**
 * Ends the process with `process.abort()`, a crash in native code, as SIGABRT on Linux and macOS
 * and exit code 134 on Windows.
 *
 * @throws Error in the test runner's own process, which it leaves running.
 */
export function abortProcess(): void {
  if (inTestRunner()) throw new Error("a chassis fixture refuses to abort the test runner");
  process.abort();
}
