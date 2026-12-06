/**
 * Where a cut object used to hang: for the picture only.
 *
 * When the collector cuts an object from the spanning tree, its record has no tree parent any
 * more, and the tree layout would have nowhere to put it. The database does not remember the
 * old parent, and has no use for it. The recording does: `formerParentsOf(timeline)` walks the
 * frames once and returns, for each frame, a Map from the identity of each object that has no
 * tree parent after that frame, and had one earlier, to the last tree parent it had. An object
 * reclaimed in a frame is in that frame's map too, so that its ghost stays where it was.
 *
 * Frames whose cut objects are the same share one Map.
 */

export function formerParentsOf(timeline) {
  const parentNow = new Map(); // id → its tree parent after the frame, or null
  const lastParent = new Map(); // id → the last tree parent it had
  let cut = new Map(); // id → former parent, for objects without a tree parent now
  const frames = [];
  for (let index = 0; index < timeline.length; index++) {
    let next = null; // a changed copy of `cut`, made when needed
    const change = () => (next ??= new Map(cut));
    const reclaimed = [];
    for (const [key, value] of timeline.frame(index).writes) {
      if (!key.startsWith("g/")) continue;
      const id = key.slice(2);
      if (value === null) {
        // Reclaimed: a ghost for this frame, then forgotten.
        const former = parentNow.get(id) ?? lastParent.get(id) ?? null;
        if (former !== null) reclaimed.push([id, former]);
        parentNow.delete(id);
        lastParent.delete(id);
        if (cut.has(id)) change().delete(id);
        continue;
      }
      const parent = value.treeParent ?? null;
      parentNow.set(id, parent);
      if (parent !== null) {
        lastParent.set(id, parent);
        if ((next ?? cut).has(id)) change().delete(id);
      } else if (lastParent.has(id) && (next ?? cut).get(id) !== lastParent.get(id)) {
        change().set(id, lastParent.get(id));
      }
    }
    if (next !== null) cut = next;
    if (reclaimed.length === 0) {
      frames.push(cut);
    } else {
      const withGhosts = new Map(cut);
      for (const [id, former] of reclaimed) withGhosts.set(id, former);
      frames.push(withGhosts);
    }
  }
  return frames;
}
