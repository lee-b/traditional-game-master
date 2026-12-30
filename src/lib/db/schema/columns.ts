import type { SqliteDatabase } from "@/lib/db/driver";

// Adds the columns a table does not have yet, one PRAGMA per call: a database
// made by an older version gains what this one's tables were made with since.
export function columnAdder(db: SqliteDatabase) {
  return (table: string, columns: Array<[name: string, ddl: string]>) => {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    for (const [name, ddl] of columns) {
      if (!existing.some((column) => column.name === name)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
      }
    }
  };
}

// The sex field was named "gender" until the rename: older databases carry the
// column under the old name, renamed in place, guarded so a database opened
// twice or created fresh does not stumble.
export function columnRenamer(db: SqliteDatabase) {
  return (table: string, renames: Array<[from: string, to: string]>) => {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    for (const [from, to] of renames) {
      if (existing.some((column) => column.name === from) && !existing.some((column) => column.name === to)) {
        db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
      }
    }
  };
}
