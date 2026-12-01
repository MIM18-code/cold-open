// The main process's entry: `Cold Open export …` runs the command line (cli/run.ts) and nothing else; any other
// launch starts the app (index.ts). The choice is made before index.ts runs, because index.ts takes the
// single-instance lock and opens the settings as it loads.
import "./page-debugger.ts"; // First on purpose: it quits a packaged app started with a page debugger switch.
import { app } from "electron";

import { cliArguments } from "./cli/args.ts";

const cli = cliArguments(process.argv, app.isPackaged);
const started = cli ? import("./cli/run.ts").then(({ runCli }) => runCli(cli)) : import("./index.ts");
started.catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});
