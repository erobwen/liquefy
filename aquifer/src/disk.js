/**
 * What Aquifer can tell of a disk, for the layers above it (Node only): whether a directory is
 * on a network filesystem, as LmdbStore checks before opening a database there. Deepwell's
 * `files.watch` uses it to read a tree on such a disk instead of watching it.
 */
export { networkFilesystem } from "./store/lock.js";
