import type { DatabaseSync } from "node:sqlite";

// QMD 2026.11.10 also repairs a legacy table on an already-stamped database.
export function needsVectorLayoutMigration(db: DatabaseSync): boolean {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  return (
    typeof version !== "number" ||
    version < 2 ||
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'vectors_vec'",
      )
      .get() !== undefined
  );
}
