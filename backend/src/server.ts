import { app, misconfigured } from "./app.js";

if (misconfigured()) {
  console.error("Refusing to start: APP_PASSWORD must be >= 24 chars and SESSION_SECRET >= 32 chars");
  process.exit(1);
}
Bun.serve({ port: 8787, hostname: "127.0.0.1", fetch: app.fetch });
console.log("propr-desk backend on http://127.0.0.1:8787");
