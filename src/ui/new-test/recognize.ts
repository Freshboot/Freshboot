export interface Recognized {
  kind: "github" | "file" | "web";
  /** The repo, or the address. */
  name: string;
  /** What the server gets. */
  link: string;
}

const PACKAGE =
  /\.(exe|msi|msix|msixbundle|appx|appxbundle|zip|tar|tgz|tar\.\w+|deb|rpm|appimage|flatpak|snap|apk|apks|xapk|apkm|aab)$/i;
const REPO = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9_.-]{1,100})$/;

/**
 * What a typed text looks like, to say it while somebody types. The server
 * looks at the link itself and has the last word. Null is not a link.
 */
export function recognize(text: string): Recognized | null {
  const typed = text.trim();
  if (!typed || /\s/.test(typed)) return null;
  if (REPO.test(typed)) {
    return { kind: "github", name: typed, link: `https://github.com/${typed}` };
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed);
  // The name of a file, not of a server.
  if (!hasScheme && !typed.includes("/") && PACKAGE.test(typed)) return null;
  const address = hasScheme ? typed : `https://${typed}`;
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  if (!["http:", "https:"].includes(url.protocol)) return null;
  const isHost =
    url.hostname.includes(".") || url.hostname === "localhost" || !!url.port;
  if (!hasScheme && !isHost) return null;
  if (/^(www\.)?github\.com$/.test(url.hostname)) {
    const [owner, repo, part] = url.pathname.split("/").filter(Boolean);
    if (owner && repo && (!part || part === "releases")) {
      const name = `${owner}/${repo.replace(/\.git$/, "")}`;
      return { kind: "github", name, link: address };
    }
  }
  const kind = PACKAGE.test(url.pathname) ? "file" : "web";
  return { kind, name: url.host, link: address };
}
