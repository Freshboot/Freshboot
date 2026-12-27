/** The page that adds a host. */
export const ADD_HOST = "/systems/add-host";

/** What is wrong with an address for a host on another computer. */
export function addressProblem(server: string): "loopback" | "http" | null {
  if (!URL.canParse(server)) return null;
  const { protocol, hostname } = new URL(server);
  if (/^(localhost|127\.[\d.]+|\[::1\])$/.test(hostname)) return "loopback";
  return protocol === "http:" ? "http" : null;
}
