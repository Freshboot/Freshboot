import type { Machine } from "@/types/tests";

/** The names of a test's machines. Twice the same system gets a number. */
export function machineNames(machines: Pick<Machine, "system">[]): string[] {
  const seen = new Map<string, number>();
  const total = new Map<string, number>();
  const add = (map: Map<string, number>, name: string) => {
    const count = (map.get(name) ?? 0) + 1;
    map.set(name, count);
    return count;
  };
  for (const { system } of machines) add(total, system.name);
  return machines.map(({ system: { name } }) => {
    const number = add(seen, name);
    return total.get(name) === 1 ? name : `${name} (${number})`;
  });
}
