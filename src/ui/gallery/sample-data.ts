/** Made up content for the gallery. Dev only, never shipped. */

export interface SampleMachine {
  id: string;
  name: string;
  system: string;
  build: string;
  status: "open" | "failed" | "starting";
  memory: number;
  size: string;
}

export const SYSTEMS = [
  "Windows 11",
  "Windows 10",
  "Ubuntu 24.04",
  "Debian 13",
  "Fedora 43",
  "Android 16",
];

const STATUSES: SampleMachine["status"][] = [
  "open",
  "open",
  "failed",
  "starting",
];

export function sampleMachines(count: number): SampleMachine[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `machine-${index + 1}`,
    name: `test-${String(Math.floor(index / SYSTEMS.length) + 1).padStart(2, "0")}-${index + 1}`,
    system: SYSTEMS[index % SYSTEMS.length],
    build: `1.${index % 12}.0`,
    status: STATUSES[index % STATUSES.length],
    memory: (index * 37) % 101,
    size: index % 2 === 0 ? "Medium" : "Large",
  }));
}

export const LONG_TEXT =
  "A name that is much too long to fit in the space it gets, so it has to be cut off at the end";
