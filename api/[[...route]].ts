import { handle } from "hono/vercel";
import { app } from "../backend/src/app.js";

// Vercel serves every /api/* request through this one function; Hono routes inside it.
const h = handle(app);
export const GET = h;
export const POST = h;
export const PUT = h;
