import { render } from "ink";
import { clientFromEnv } from "../../client/src/index.js";
import { App } from "./App.js";

if (!process.stdin.isTTY) {
  console.error("The TUI needs an interactive terminal.");
  process.exit(1);
}
render(<App client={clientFromEnv()} />, { alternateScreen: true });
