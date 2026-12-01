import { app } from "./app";

Bun.serve({ port: 8787, hostname: "127.0.0.1", fetch: app.fetch });
console.log("propr-desk backend on http://127.0.0.1:8787");
