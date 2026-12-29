/**
 * Lets only so many run at once. The others wait in line, and the one that
 * ends hands its place over.
 */
export class AtOnce {
  /** How many wait. */
  waiting = 0;
  private free: number;
  private readonly line: (() => void)[] = [];

  constructor(places: number) {
    this.free = places;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else {
      this.waiting++;
      await new Promise<void>((go) => this.line.push(go));
      this.waiting--;
    }
    try {
      return await work();
    } finally {
      const next = this.line.shift();
      if (next) next();
      else this.free++;
    }
  }
}
