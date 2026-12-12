import getWorld from "@liquefy/reactive";

/**
 * World (from @liquefy/reactive)
 */
export const world = getWorld({
  name: "cascade.component",
});

/**
 * World functions
 */
export const {
  observable,
  temporal,
  deeplyObservable,
  isObservable,
  isTemporal,
  // ensure() is repeat() - the name to use (see @liquefy/reactive).
  ensure,
  repeat,
  linkRepeater,
  finalize,
  establish,
  dispose,
  withoutRecording,
  sameAsPreviousDeep,
  invalidateOnChange,
  postponeInvalidations,
  continueInvalidations,
  onTransactionEnd,
  meta,
  untrackedMeta,
  innerMeta,
  flush,
  accessInitialValues,
  declareState,
  declareGiven,
  retractRepeater,
  holdRepeater,
  releaseRepeater,
  refreshIfNeeded,
  state,
} = world;
