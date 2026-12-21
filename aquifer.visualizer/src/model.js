/**
 * The visualizer's model: which recording is loaded, where in it we are, and what is selected.
 *
 * An observable (cascade.component), written only from event handlers and the play timer, so
 * every write lands at the baseline (cascade manual 9.3, 11.1). The recording itself is plain
 * data held by reference: replacing it is the change, nothing inside it is observed.
 */

import { observable, postponeInvalidations, continueInvalidations } from "@liquefy/cascade.component";
import { recordScenario, scenarios } from "./recording/scenarios.js";
import { formerParentsOf } from "./view/formerParents.js";
import { describe } from "./view/describe.js";

export const model = observable({
  scenarioKey: "delete-document",
  seed: 1,
  transactions: 40,
  recording: null, // { scenario, parameters, options, timeline, id }
  error: null,
  frame: 0,
  playing: false,
  speed: 4, // frames per second
  selected: null, // an object id, or "R:<id>" for a region or meta-region
  showPossible: true,
  metaPossible: false, // also the possible references between meta-regions (many, and coarse)
  showWeak: true,
  cohortColors: false, // one color for all cohorts, or a color each
  cohortOutlines: true, // an outline around each cohort's members
  treeLayout: true, // the spanning tree as a strict tree, the rest floating around it
  sidebarTab: "step", // "step", "cohorts" or "legend"
  deferCuts: false, // deferred cuts and holds; reset to the scenario's default when one is chosen
  // Size caps that override the scenario's, as typed ("" for the scenario's own): small ones
  // build meta-regions from a few regions.
  regionCap: "",
  clusterCap: "",
  fitRequest: 0,
});

/** Several writes that make one change: one rebuild (cascade manual 11.20). */
export function change(action) {
  postponeInvalidations();
  try {
    action();
  } finally {
    continueInvalidations();
  }
}

let recordings = 0;

/** Records the chosen scenario and shows its first frame. */
export function load(scenarioKey = model.scenarioKey, { deferCuts } = {}) {
  let recording = null;
  let error = null;
  if (deferCuts === undefined) deferCuts = scenarios.find((s) => s.key === scenarioKey)?.deferCuts ?? false;
  const overrides = {};
  for (const name of ["regionCap", "clusterCap"]) {
    const value = Number(model[name]);
    if (model[name] !== "" && Number.isFinite(value) && value >= 2) overrides[name] = value;
  }
  try {
    const parameters = scenarioKey === "random" ? { seed: Number(model.seed) || 1, transactions: Number(model.transactions) || 40 } : {};
    recording = { ...recordScenario(scenarioKey, parameters, { deferCuts, overrides }), id: ++recordings };
  } catch (caught) {
    error = String(caught?.stack ?? caught);
  }
  change(() => {
    model.scenarioKey = scenarioKey;
    model.deferCuts = deferCuts;
    model.recording = recording;
    model.error = error;
    model.frame = 0;
    model.playing = false;
    model.selected = null;
  });
}

export function lastFrame() {
  return model.recording ? model.recording.timeline.length - 1 : 0;
}

export function goTo(frame) {
  model.frame = Math.max(0, Math.min(lastFrame(), frame));
}

const isTransaction = (frame) => frame.kind === "transaction" || frame.kind === "start";

/** The next or previous user transaction. */
export function goToTransaction(direction) {
  const { timeline } = model.recording;
  goTo(direction > 0 ? timeline.next(model.frame, isTransaction) : timeline.previous(model.frame, isTransaction));
}

/**
 * The view of a frame. The last few are cached: the play timer and selection ask again.
 *
 * Each object that has been cut from the spanning tree is given its `formerParent`, from the
 * recording (view/formerParents.js), and the view lists those links as `formerEdges`, apart
 * from the database's edges: the tree layout keeps such an object where it was.
 */
const cache = new Map();
const formerParents = new WeakMap(); // timeline → its former parents, frame by frame
export function viewAt(recording, index) {
  const key = `${recording.id}:${index}`;
  if (!cache.has(key)) {
    const { timeline } = recording;
    const view = describe(timeline.stateAt(index), timeline.stateAt(index - 1), timeline.frame(index));
    if (!formerParents.has(timeline)) formerParents.set(timeline, formerParentsOf(timeline));
    const former = formerParents.get(timeline)[index] ?? new Map();
    const shown = new Set(view.objects.map((object) => object.id));
    view.formerEdges = [];
    for (const object of view.objects) {
      const parent = object.treeParent ? null : former.get(object.id) ?? null;
      object.formerParent = parent !== null && shown.has(parent) ? parent : null;
      if (object.formerParent !== null) {
        view.formerEdges.push({ id: `former:${parent}>${object.id}`, source: parent, target: object.id, kind: "former", label: "was its tree parent" });
      }
    }
    cache.set(key, view);
    if (cache.size > 16) cache.delete(cache.keys().next().value);
  }
  return cache.get(key);
}
