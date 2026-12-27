import { inArray } from "drizzle-orm";
import type { AcceptedLicense } from "../../types/systems.ts";
import type { Db } from "../db/database.ts";
import { acceptedLicenses } from "./tables.ts";

/** Who accepted which license. Somebody is asked once, not at every build. */
export class Licenses {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  list(): AcceptedLicense[] {
    return this.db.select().from(acceptedLicenses).all();
  }

  /** Those of these that were accepted before. */
  of(licenses: string[]): AcceptedLicense[] {
    return this.db
      .select()
      .from(acceptedLicenses)
      .where(inArray(acceptedLicenses.license, licenses))
      .all();
  }

  /** The first one who accepted stays. */
  keep(accepted: AcceptedLicense[]): void {
    for (const one of accepted) {
      this.db.insert(acceptedLicenses).values(one).onConflictDoNothing().run();
    }
  }
}
