// `fp-plugin-api migrate`: apply migrations/*.sql in name order, once each, in one transaction.
// Runs as the plugin's migration role. A changed, already-applied file is an error: add a new file.

import { type SQL } from "bun";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export async function migrate(db: SQL, directory: string): Promise<string[]> {
  const files = readdirSync(directory).filter((name) => name.endsWith(".sql")).sort();
  const applied: string[] = [];
  await db.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('fp-plugin-migrations'))`;
    await tx`CREATE TABLE IF NOT EXISTS plugin_migrations (
      version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`;
    const done = new Map<string, string>();
    for (const row of await tx<{ version: string; checksum: string }[]>`SELECT version, checksum FROM plugin_migrations`) {
      done.set(row.version, row.checksum);
    }
    for (const name of files) {
      const text = readFileSync(join(directory, name), "utf8");
      const checksum = new Bun.CryptoHasher("sha256").update(text).digest("hex");
      const previous = done.get(name);
      if (previous !== undefined) {
        if (previous !== checksum) throw new Error(`Applied migration ${name} was changed; add a new migration instead`);
        continue;
      }
      await tx.unsafe(text);
      await tx`INSERT INTO plugin_migrations (version, checksum) VALUES (${name}, ${checksum})`;
      applied.push(name);
    }
  });
  return applied;
}
