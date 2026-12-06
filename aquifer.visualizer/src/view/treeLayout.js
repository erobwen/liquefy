/**
 * The spanning tree as a strict tree, for a graph whose other parts float around it.
 *
 * `treeLayout(objects)` takes a view's objects ({ id, treeParent, formerParent, region, display })
 * and returns
 *
 *   positions  Map(id → { x, y }) for every object on the tree under the root: the root at the
 *              top, each child one level below its parent, a parent centred over its children,
 *              and the subtrees of siblings side by side, never overlapping
 *   hanging    [{ top, bottom }] for the tree edges of objects that are not under the root, such
 *              as those of a suspended region: each child is to be kept below its parent, but
 *              the subtree as a whole is free to float
 *   rows       [[id, ...]] for the children of each such object, in order: to be kept on one
 *              line, left to right, so that a floating subtree is a tree too
 *
 * An object that has been cut from the tree, and whose former parent is known
 * (view/formerParents.js), is placed as if it still hung there: it, and what hangs from it, stay
 * where they were while the collector decides about them. So does the ghost of an object that
 * was just reclaimed.
 *
 * Children are ordered so that those in their parent's region come first, then the rest region
 * by region, so that a region's objects are next to each other as far as the tree allows.
 */

export const LEVEL_GAP = 70;
export const SIBLING_GAP = 52;

export function treeLayout(objects, { levelGap = LEVEL_GAP, siblingGap = SIBLING_GAP } = {}) {
  const byId = new Map();
  for (const object of objects) byId.set(object.id, object);
  // Where an object hangs, for the picture: its tree parent, or else the one it had.
  const parentOf = (object) => object.treeParent ?? object.formerParent ?? null;
  const children = new Map(); // id → its tree children
  let root = null;
  for (const object of byId.values()) {
    if (object.display === "root") root = object;
    const parent = parentOf(object);
    if (parent === null || parent === object.id || !byId.has(parent)) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(object);
  }
  const compareIds = (a, b) => a.id.localeCompare(b.id, undefined, { numeric: true });
  for (const [parent, list] of children) {
    const home = byId.get(parent).region;
    list.sort((a, b) => {
      const inHomeA = a.region === home ? 0 : 1;
      const inHomeB = b.region === home ? 0 : 1;
      if (inHomeA !== inHomeB) return inHomeA - inHomeB;
      if (a.region !== b.region) return String(a.region).localeCompare(String(b.region), undefined, { numeric: true });
      return compareIds(a, b);
    });
  }

  // Under the root: leaves take the next free column, a parent is centred over its children.
  const positions = new Map();
  if (root !== null) {
    let column = 0;
    const place = (object, depth, path) => {
      const below = (children.get(object.id) || []).filter((child) => !path.has(child.id));
      let x;
      if (below.length === 0) {
        x = column * siblingGap;
        column++;
      } else {
        path.add(object.id);
        const xs = below.map((child) => place(child, depth + 1, path));
        path.delete(object.id);
        x = (xs[0] + xs[xs.length - 1]) / 2;
      }
      positions.set(object.id, { x, y: depth * levelGap });
      return x;
    };
    const rootX = place(root, 0, new Set());
    for (const position of positions.values()) position.x -= rootX; // the root at the origin
  }

  // Tree edges that are not under the root keep their direction only.
  // They are walked from their tops, so that parents that form a loop give no constraints.
  const hanging = [];
  const rows = [];
  const walk = (object, seen) => {
    const row = [];
    for (const child of children.get(object.id) || []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      hanging.push({ top: object.id, bottom: child.id });
      row.push(child.id);
      walk(child, seen);
    }
    if (row.length > 1) rows.push(row);
  };
  for (const object of byId.values()) {
    if (positions.has(object.id)) continue;
    const parent = parentOf(object);
    const isTop = parent === null || parent === object.id || !byId.has(parent);
    if (isTop) walk(object, new Set([object.id]));
  }
  return { positions, hanging, rows };
}

/** A signature of a layout, to tell when it changed. */
export function layoutSignature({ positions, hanging, rows }) {
  const parts = [];
  for (const [id, { x, y }] of positions) parts.push(`${id}:${x},${y}`);
  for (const { top, bottom } of hanging) parts.push(`${top}>${bottom}`);
  for (const row of rows) parts.push(row.join("-"));
  return parts.join("|");
}
