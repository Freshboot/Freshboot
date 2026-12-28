import type { Site } from "@/types/network";

/**
 * The sites of one test that another did not contact. What the system does by
 * itself is left out.
 */
export function onlyIn(sites: Site[], other: Site[]): Site[] {
  const known = new Set(other.map(({ site }) => site));
  const seen = new Set<string>();
  return sites.filter(({ site, system }) => {
    if (system || known.has(site) || seen.has(site)) return false;
    seen.add(site);
    return true;
  });
}
