/**
 * A device file whose default export carries the device brand without coming from `device()`,
 * which would refuse it: it has no height, so the FRU data that the Worker host answers with has
 * none either.
 */
export default {
  [Symbol.for("racku.device")]: true,
  model: "hand-made",
  needs: {},
  provides: {},
  priority: 0,
  swap: "hot",
};
