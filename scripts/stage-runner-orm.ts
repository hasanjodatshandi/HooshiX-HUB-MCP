import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const output = join("out", "extension", "runner", "node_modules");
for (const name of ["@mikro-orm/core", "@mikro-orm/sql", "kysely"]) {
  const target = join(output, name);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join("node_modules", name), target, { recursive: true });
}
