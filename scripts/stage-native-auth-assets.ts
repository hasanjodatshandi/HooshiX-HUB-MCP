import { copyFileSync, mkdirSync } from "node:fs";
const source = new URL(
  "../src/native-auth/presentation/panel.css",
  import.meta.url,
);
const destination = new URL(
  "../out/native-auth/presentation/",
  import.meta.url,
);
mkdirSync(destination, { recursive: true });
copyFileSync(source, new URL("panel.css", destination));
