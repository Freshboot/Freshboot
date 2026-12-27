/** Paths inside a machine, with the marks its system uses. */

const separator = (path: string) => (path.includes("\\") ? "\\" : "/");

/** The folder around one, or null at the top. */
export function parentOf(path: string): string | null {
  const mark = separator(path);
  const at = path.lastIndexOf(mark);
  if (at < 0 || at === path.length - 1) return null;
  // A drive and the root keep their mark, C: alone is not a folder.
  const parent = path.slice(0, at);
  return parent === "" || parent.endsWith(":") ? parent + mark : parent;
}

export function childOf(path: string, name: string): string {
  const mark = separator(path);
  return path.endsWith(mark) ? path + name : path + mark + name;
}
