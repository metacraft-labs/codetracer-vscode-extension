/**
 * Where a trace folder keeps its copy of a source file: the layout of a
 * recording's `files/` payload.
 *
 * A recording names its sources by absolute path, and the replay reads the
 * copy of `<absolute path>` from `<trace folder>/files/<absolute path with
 * its root removed>`. The root is everything `path.parse` calls the root: `/`
 * on POSIX; on Windows the drive and its separator (`C:\`), or a UNC
 * `\\server\share\`. So `/home/u/main.nim` is kept at `files/home/u/main.nim`
 * and `C:\Users\u\main.nim` at `files\Users\u\main.nim`. This is the mapping
 * CodeTracer's replay uses to find a copy (its exact candidate drops the
 * path's prefix and root components) and the one its own writers use when
 * they fill `files/` (a leading `/`, or a drive with its separator, removed).
 *
 * Kept in a module of its own, with no `vscode` import, so the extension and
 * its tests use the same mapping and it can be checked for both platforms'
 * paths on any host.
 */
import * as path from "path";

/**
 * `<folder>/files/<sourcePath without its root>`. `pathApi` is the platform
 * whose paths `folder` and `sourcePath` are (the host's by default;
 * `path.win32` or `path.posix` to compute another platform's layout).
 * Throws when `sourcePath` is not absolute: a relative path names no single
 * file, so it has no place in the payload.
 */
export function tracePayloadPath(
  folder: string,
  sourcePath: string,
  pathApi: path.PlatformPath = path
): string {
  if (!pathApi.isAbsolute(sourcePath)) {
    throw new Error(`not an absolute source path: ${sourcePath}`);
  }
  // `isAbsolute` rejects a drive-relative Windows path (`C:foo`), so every
  // path reaching here starts with a root that ends in a separator.
  const { root } = pathApi.parse(sourcePath);
  return pathApi.join(folder, "files", sourcePath.slice(root.length));
}
