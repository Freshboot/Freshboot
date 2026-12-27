import {
  defaultSettings,
  Settings as Shape,
  type SettingsChange,
} from "../../types/settings.ts";
import { atomic, type Db } from "../db/database.ts";
import { log } from "../log.ts";
import { settings } from "./tables.ts";

/** The settings of the server, always complete and of the right type. */
export class Settings {
  private readonly db: Db;
  private values: Shape;

  constructor(db: Db) {
    this.db = db;
    this.values = this.load();
  }

  private load(): Shape {
    const values: Record<string, unknown> = { ...defaultSettings };
    for (const { name, value } of this.db.select().from(settings).all()) {
      const type = (
        Shape.shape as Record<string, (typeof Shape.shape)[keyof Shape]>
      )[name];
      // One that was removed in a later version.
      if (!type) continue;
      try {
        values[name] = type.parse(JSON.parse(value));
      } catch (error) {
        log.warn("a stored setting is wrong, using the default", {
          name,
          error,
        });
      }
    }
    return values as Shape;
  }

  get<N extends keyof Shape>(name: N): Shape[N] {
    return this.values[name];
  }

  /** Reads them again, for one that a command on the server can change. */
  reload(): this {
    this.values = this.load();
    return this;
  }

  all(): Shape {
    return { ...this.values };
  }

  change(change: SettingsChange): void {
    atomic(this.db, () => {
      for (const [name, value] of Object.entries(change)) {
        if (value === undefined) continue;
        const text = JSON.stringify(value);
        this.db
          .insert(settings)
          .values({ name, value: text })
          .onConflictDoUpdate({ target: settings.name, set: { value: text } })
          .run();
      }
    });
    this.values = this.load();
  }
}
