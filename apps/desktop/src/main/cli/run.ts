// The command line inside the app: `Cold Open export …` (see args.ts). It runs instead of the app, so none of the
// app's setup happens: no single-instance lock (a running copy keeps its windows and never sees these arguments),
// no settings, recent files or services. Chromium's profile goes to a throwaway folder that is deleted at the end.
import { app } from "electron";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { renderPdf } from "../services/print.ts";
import { CliError, EXIT, USAGE, listedCommands, parseCommand, type ExitCode } from "./args.ts";
import { runExport, type ExportResult } from "./export.ts";
import { describeDraft, runDraft } from "./draft.ts";

export function runCli(args: string[]): void {
  app.setName("Cold Open");
  const desktopProfile = app.commandLine.hasSwitch("user-data-dir") ? app.getPath("userData") : join(app.getPath("appData"), "Cold Open");
  const profile = mkdtempSync(join(tmpdir(), "cold-open-cli-"));
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  // The PDF renderer is a hidden page; the GPU process would only add start-up time and log noise.
  app.disableHardwareAcceleration();
  // No Dock icon, no menu bar takeover: this is a tool run from a terminal.
  if (process.platform === "darwin") app.setActivationPolicy("prohibited");
  // The hidden print window closing must not end the run.
  app.on("window-all-closed", () => undefined);
  void main(args, desktopProfile).then(async (code) => {
    await flush();
    // Best effort: Chromium may still write its Local State file as the process exits. macOS clears old files in
    // $TMPDIR on its own.
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* the export's exit code stands */ }
    app.exit(code);
  });
}

async function main(args: string[], desktopProfile: string): Promise<ExitCode> {
  let json = args.includes("--json");
  try {
    if (args[0] === "import-pdf") {
      if (args.length === 2 && ["--help", "-h"].includes(args[1]!)) return (out(USAGE), EXIT.ok);
      const { importPdf, describePdf } = await import("./import-pdf.ts");
      const { readPages } = await import("./pdf-reader.ts");
      const result = await importPdf(args.slice(1), process.cwd(), readPages);
      for (const warning of result.warnings) err(`cold-open: warning: ${warning}\n`);
      out(json ? `${JSON.stringify({ ok: true, ...result })}\n` : describePdf(result));
      return EXIT.ok;
    }
    if (args[0] === "mcp") {
      if (args.length !== 1) throw new CliError(EXIT.usage, "The mcp command takes no arguments.");
      await app.whenReady();
      const { serve } = await import("../ai-apps/stdio.ts");
      await serve(desktopProfile, app.getVersion());
      return EXIT.ok;
    }
    const command = parseCommand(args);
    if (command.kind === "help") {
      if (!json) return (out(USAGE), EXIT.ok);
      const { tools } = await import("../ai-apps/tools.ts");
      const mcpTools = Object.keys(tools).map(name => "cold_open_" + name).sort();
      out(JSON.stringify({ ok: true, version: app.getVersion(), commands: listedCommands(), mcpTools,
        exitCodes: EXIT, usage: USAGE }) + "\n");
      return EXIT.ok;
    }
    if (command.kind === "version") {
      out((json ? JSON.stringify({ ok: true, version: app.getVersion() }) : app.getVersion()) + "\n");
      return EXIT.ok;
    }
    if (command.kind === "inspect" || command.kind === "edit") {
      json = command.json;
      const result = await runDraft(command, process.cwd());
      for (const warning of result.warnings) err(`cold-open: warning: ${warning}\n`);
      out(json ? JSON.stringify({ ok: true, ...result }) + "\n" : describeDraft(result));
      return EXIT.ok;
    }
    if (command.kind === "outline" || command.kind === "review") {
      json = command.json;
      const { runPlanning, describePlanning } = await import("./planning.ts");
      const result = await runPlanning(command, process.cwd());
      for (const warning of result.warnings) err(`cold-open: warning: ${warning}\n`);
      out(json ? JSON.stringify({ ok: true, ...result }) + "\n" : describePlanning(result));
      return EXIT.ok;
    }
    json = command.options.json;
    await app.whenReady();
    const result = await runExport(command.options, { cwd: process.cwd(), renderSystemPdf: renderPdf });
    report(result, json);
    return EXIT.ok;
  } catch (error) {
    const code = error instanceof CliError ? error.code : EXIT.failed;
    const text = error instanceof Error ? error.message : String(error);
    err(`cold-open: ${text}\n`);
    const details = error instanceof CliError ? error.details : undefined;
    if (json) out(`${JSON.stringify({ ok: false, code, error: text, ...details })}\n`);
    return code;
  }
}

function report(result: ExportResult, json: boolean): void {
  for (const warning of result.warnings) err(`cold-open: warning: ${warning}\n`);
  if (json) return out(`${JSON.stringify({ ok: true, ...result })}\n`);
  for (const output of result.outputs) {
    const pages = output.pages === undefined ? "" : ` (${output.pages} ${output.pages === 1 ? "page" : "pages"}${output.titlePage ? " with a title page" : ""}${output.fonts === "system" ? ", system fonts" : ""})`;
    out(`Wrote ${output.path}${pages}\n`);
  }
}

const pending: Promise<void>[] = [];
function write(stream: NodeJS.WriteStream, text: string): void {
  pending.push(new Promise((done) => stream.write(text, () => done())));
}
const out = (text: string) => write(process.stdout, text);
const err = (text: string) => write(process.stderr, text);
/** app.exit ends the process at once; a piped stdout may still hold the last lines. */
const flush = () => Promise.all(pending);

