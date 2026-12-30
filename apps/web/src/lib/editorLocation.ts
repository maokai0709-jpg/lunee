export interface EditorLocation {
  cwd: string;
  path: string;
  /** The file is outside the project, so its folder is only where the file lives, not a workspace. */
  standalone: boolean;
}

const slashes = (path: string) => path.replace(/\\/g, "/");
const isAbsolute = (path: string) => /^(?:\/|~\/|[A-Za-z]:\/)/.test(slashes(path));

/** The core rejects a path outside the folder it is given, so an absolute path is read without one. */
export const readFolder = (cwd: string | null, path: string) => (isAbsolute(path) ? "" : (cwd ?? ""));

/** Editor tabs hold paths relative to a folder: the project for its own files, else the file's own folder. */
export function editorLocation(cwd: string | null, path: string, resolvedPath: string): EditorLocation {
  const root = cwd ? `${slashes(cwd).replace(/\/+$/, "")}/` : null;
  if (cwd && root) {
    for (const candidate of [slashes(path), slashes(resolvedPath)]) {
      const relative = isAbsolute(candidate) ? (candidate.startsWith(root) ? candidate.slice(root.length) : null) : candidate.replace(/^(?:\.\/)+/, "");
      if (relative && !relative.split("/").includes("..")) return { cwd, path: relative, standalone: false };
    }
  }
  const cut = Math.max(resolvedPath.lastIndexOf("/"), resolvedPath.lastIndexOf("\\"));
  const folder = resolvedPath.slice(0, cut);
  return {
    cwd: folder === "" || /^[A-Za-z]:$/.test(folder) ? resolvedPath.slice(0, cut + 1) : folder,
    path: resolvedPath.slice(cut + 1),
    standalone: true,
  };
}
