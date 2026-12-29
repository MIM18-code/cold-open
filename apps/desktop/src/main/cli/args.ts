// The command line: `cold-open export <script> --pdf out.pdf`. No Electron in here, so it can be tested in Node.
import { parseArgs } from "node:util";
import type { Paper, SceneNumberSide } from "../../renderer/features/print/options.ts";

/** Exit codes. Scripts and agents branch on these, so never renumber one. */
export const EXIT = {
  ok: 0,
  /** Anything unexpected: the message says what. */
  failed: 1,
  /** The command line itself is wrong. */
  usage: 2,
  /** The input can't be read or isn't a screenplay Cold Open can open. */
  input: 3,
  /** An output exists (without --force), or can't be written. */
  output: 4,
  /** Courier can't print some characters and --no-system-fonts was given. */
  glyphs: 5,
  /** The script can't be delivered as it is: duplicate scene numbers, or no revised pages for --revised-only. */
  script: 6,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** A failure with the exit code that names its kind. The message goes to stderr as it is. */
export class CliError extends Error {
  readonly code: ExitCode;
  /** Extra facts for --json output, such as the characters Courier can't print. */
  readonly details: Record<string, unknown> | undefined;
  constructor(code: ExitCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "CliError";
  }
}

export interface ExportOptions {
  input: string;
  pdf?: string;
  fdx?: string;
  fountain?: string;
  sex?: string;
  /** Printing settings (print.* in Settings > Printing). Unset ones take the app's defaults. */
  titlePage?: boolean;
  sceneNumbers?: SceneNumberSide;
  paper?: Paper;
  header?: string;
  revisionMarks?: boolean;
  revisionColors?: boolean;
  revisedOnly: boolean;
  /** Fail instead of rendering with system fonts when Courier can't print a character. */
  systemFonts: boolean;
  force: boolean;
  json: boolean;
}

export type DraftCommand =
  | { kind: "inspect"; input: string; lines: boolean; json: boolean }
  | { kind: "edit"; input: string; changes: string; out?: string; json: boolean };

export type PlanningCommand =
  | { kind: "outline"; input: string; plan?: string; out?: string; json: boolean }
  | { kind: "review"; earlier: string; later: string; author?: string; from?: string; through?: string; includeShared: boolean; json: boolean };

export type Command = { kind: "help" } | { kind: "version" } | { kind: "export"; options: ExportOptions } | DraftCommand | PlanningCommand;

export const USAGE = `Usage: cold-open export <script> [--pdf FILE] [--fdx FILE] [--fountain FILE] [--sex FILE] [options]
       cold-open inspect <script> [--lines] [--json]
       cold-open edit <script> --changes FILE [--out COPY.screenplay] [--json]

Inspect shows page and word counts, scenes, characters and formatting issues.
Add --lines for the screenplay text. Use --json for line numbers and sourceHash.
Edit previews replacements. Add --out to write a new Cold Open file. It never
overwrites a file. The changes file is JSON, for example:
  {"sourceHash":"<from inspect>","changes":[{"line":2,"before":"Hi.","after":"Hello."}]}

Export converts a screenplay (.fdx, .fountain, .screenplay) without opening a window. Give at least one output.
The PDF comes from the same exporter as File > Export PDF….

Outputs:
  --pdf FILE              PDF with the printing settings below
  --fdx FILE              Final Draft
  --fountain FILE         Fountain
  --sex FILE              Movie Magic Scheduling breakdown (.sex)
  --force                 Replace outputs that already exist

PDF settings (defaults as in Settings > Printing):
  --title-page            Print the title page when the script has one (default)
  --no-title-page         Leave the title page out
  --scene-numbers SIDE    both (default), left, right or none
  --revised-only          Only the pages with revisions, no title page
  --paper SIZE            letter (default) or a4
  --header TEXT           Text at the top of every numbered page
  --no-revision-marks     No revision marks in the right margin
  --revision-colors       Revised pages on their revision's paper color
  --no-system-fonts       Fail (exit 5) when Courier can't print a character, instead of
                          rendering the PDF with system fonts

cold-open import-pdf <script.pdf> [--lines] [--out FILE] [--json]
  Preview selectable text without changing the PDF. Add --lines to read the text.
  --out FILE              Save a new .fdx, .fountain or .screenplay copy
  --expect-hash HASH      Stop if the PDF differs from the JSON preview's sourceHash
  --title auto|yes|no     Treat the first page as a title page (default auto)
  --keep-headers          Keep page numbers and repeated headers
  --allow-blank-pages     Save even if some pages have no detectable script text

Other:
  --json                  Print the result as one JSON object on stdout
  --version               Print the version
  -h, --help              Print this help

Exit codes:
  0  done
  1  command failed
  2  bad command line
  3  the input can't be read or opened
  4  an output file exists (only export accepts --force) or can't be written
  5  characters Courier can't print, with --no-system-fonts
  6  the script can't be exported or updated, or the changes no longer match

Inspect, edit and export leave settings, recent files and open windows alone.

cold-open outline SCRIPT [--plan FILE.json [--out COPY.screenplay]] [--json]
  List scenes and act lengths. Preview a move using the sourceHash and line numbers
  from this report. A plan contains sourceHash, sceneLines, sectionLine and
  beforeSceneLine. Use null for the top level or the end of a section.
  Optional targets are a list of {sectionLine, eighths}. Only --out saves a new copy.

cold-open review EARLIER.screenplay LATER.screenplay [--json] [--author NAME]
                 [--from YYYY-MM-DD] [--through YYYY-MM-DD] [--include-shared]
  Compare pending tracked edits in two saved drafts. Dates are inclusive, in local time.
  Edits unchanged in both drafts stay hidden unless you give --include-shared.

cold-open mcp       Connect a local AI app over stdio. First enable Tools > AI Apps in one script.
cold-open help --json   List commands, AI Apps tools and exit codes without opening a script.
`;

const SIDES: readonly SceneNumberSide[] = ["both", "left", "right", "none"];
const PAPERS: readonly Paper[] = ["letter", "a4"];

/**
 * The arguments after the program (and, from source, after the app folder), when they ask for the command line;
 * otherwise null and the app starts as usual. A standalone help or version flag can
 * also take --json. Other Finder launches with switches still open the app.
 */
export function cliArguments(argv: readonly string[], packaged: boolean): string[] | null {
  const args = argv.slice(packaged ? 1 : 2);
  if (args.length === 2 && args[1] === "--json" && ["--help", "-h", "--version"].includes(args[0]!)) return args;
  // Chromium switches (--user-data-dir=…, --inspect) may come before the command.
  const first = args.findIndex((arg) => !arg.startsWith("-"));
  if (first >= 0 && ["export", "inspect", "edit", "outline", "review", "help", "mcp"].includes(args[first]!)) return args.slice(first);
  if (args.length === 1 && ["--help", "-h", "--version"].includes(args[0]!)) return args;
  if (first >= 0 && args[first] === "import-pdf") return args.slice(first);
  return null;
}

/** Use the same command lines as the launcher. A mention in prose is not an entry point. */
export function listedCommands(): string[] {
  const names = [...USAGE.matchAll(/^(?:Usage: )?[ \t]*cold-open ([a-z][a-z-]*)\b/gm)].map(match => match[1]!);
  return [...new Set(names)].filter(name => cliArguments(["cold-open", name], true)).sort();
}

/** Parse `cliArguments`. Throws CliError(EXIT.usage) with a message that says what to fix. */
export function parseCommand(args: readonly string[]): Command {
  const [command, ...rest] = args;
  if (command === "help" || command === "--help" || command === "-h") return { kind: "help" };
  if (command === "--version") return { kind: "version" };
  if (command === "outline" || command === "review") return parsePlanning(command, rest);
  if (command === "inspect" || command === "edit") return parseDraft(command, rest);
  if (command !== "export") throw usage(`Unknown command "${command ?? ""}".`);
  const options: ExportOptions = { input: "", revisedOnly: false, systemFonts: true, force: false, json: false };
  const inputs: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") { inputs.push(...rest.slice(i + 1)); break; }
    if (!arg.startsWith("-") || arg === "-") { inputs.push(arg); continue; }
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = rest[++i];
      if (next === undefined || (next.startsWith("--") && next.length > 2)) throw usage(`${name} needs a value.`);
      return next;
    };
    // An empty path (an unset shell variable) would otherwise skip that output without a word.
    const path = (): string => { const given = value(); if (!given) throw usage(`${name} needs a file name.`); return given; };
    const flag = () => { if (inline !== undefined) throw usage(`${name} takes no value.`); };
    switch (name) {
      case "-h": case "--help": return { kind: "help" };
      case "--pdf": options.pdf = path(); break;
      case "--fdx": options.fdx = path(); break;
      case "--sex": options.sex = path(); break;
      case "--fountain": options.fountain = path(); break;
      case "--force": flag(); options.force = true; break;
      case "--json": flag(); options.json = true; break;
      case "--title-page": flag(); options.titlePage = true; break;
      case "--no-title-page": flag(); options.titlePage = false; break;
      case "--revised-only": flag(); options.revisedOnly = true; break;
      case "--revision-marks": flag(); options.revisionMarks = true; break;
      case "--no-revision-marks": flag(); options.revisionMarks = false; break;
      case "--revision-colors": flag(); options.revisionColors = true; break;
      case "--no-revision-colors": flag(); options.revisionColors = false; break;
      case "--system-fonts": flag(); options.systemFonts = true; break;
      case "--no-system-fonts": flag(); options.systemFonts = false; break;
      case "--header": options.header = value(); break;
      case "--scene-numbers": {
        const side = value().toLowerCase() as SceneNumberSide;
        if (!SIDES.includes(side)) throw usage(`--scene-numbers takes ${SIDES.join(", ")}.`);
        options.sceneNumbers = side;
        break;
      }
      case "--paper": {
        const paper = value().toLowerCase() as Paper;
        if (!PAPERS.includes(paper)) throw usage(`--paper takes ${PAPERS.join(" or ")}.`);
        options.paper = paper;
        break;
      }
      default: throw usage(`Unknown option ${name}.`);
    }
  }
  if (inputs.length !== 1) throw usage(inputs.length ? `Give one script; got ${inputs.length}: ${inputs.join(", ")}.` : "Give the script to convert.");
  options.input = inputs[0]!;
  if (!options.pdf && !options.fdx && !options.fountain && !options.sex) throw usage("Give at least one output: --pdf, --fdx, --fountain or --sex.");
  return { kind: "export", options };
}

function parseDraft(kind: DraftCommand["kind"], args: string[]): DraftCommand | { kind: "help" } {
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" }, json: { type: "boolean" },
        lines: { type: "boolean" },
        changes: { type: "string", multiple: true },
        out: { type: "string", multiple: true },
      },
    });
    if (values.help) return { kind: "help" };
    const input = positionals[0], json = !!values.json;
    if (!input || positionals.length !== 1) throw usage("Give one input script.");
    if (kind === "inspect") {
      if (values.changes || values.out) throw usage("Only edit takes --changes or --out.");
      return { kind, input, json, lines: !!values.lines };
    }
    if (values.lines) throw usage("Only inspect takes --lines.");
    if (values.changes?.length !== 1 || !values.changes[0]) throw usage("Give one --changes JSON file.");
    if (values.out && (values.out.length !== 1 || !/\.screenplay$/i.test(values.out[0]!))) {
      throw usage("Use --out with one new .screenplay file.");
    }
    return { kind, input, json, changes: values.changes[0], ...(values.out && { out: values.out[0] }) };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw usage((error as Error).message);
  }
}

function parsePlanning(command: PlanningCommand["kind"], args: string[]): Command {
  if (args.includes("--help") || args.includes("-h")) return { kind: "help" };
  const common = { json: { type: "boolean" } } as const;
  try {
    if (command === "outline") {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
        ...common, plan: { type: "string" }, out: { type: "string" },
      } });
      if (positionals.length !== 1 || !positionals[0]) throw usage("Give one script to outline.");
      if (values.plan === "" || values.out === "") throw usage("Give a file name after --plan or --out.");
      if (values.out && (!values.plan || !/\.screenplay$/i.test(values.out))) throw usage("Use --out COPY.screenplay with --plan FILE.json.");
      return { kind: "outline", input: positionals[0], plan: values.plan, out: values.out, json: !!values.json };
    }
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      ...common, author: { type: "string" }, from: { type: "string" }, through: { type: "string" }, "include-shared": { type: "boolean" },
    } });
    if (positionals.length !== 2 || !positionals.every(file => /\.screenplay$/i.test(file)))
      throw usage("Give two .screenplay files, earlier draft first. FDX and Fountain files have no tracked edits.");
    for (const date of [values.from, values.through]) {
      if (date === undefined) continue;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)
        throw usage("Use a valid calendar date in YYYY-MM-DD format.");
    }
    if (values.from && values.through && values.from > values.through) throw usage("--from falls after --through.");
    return { kind: "review", earlier: positionals[0]!, later: positionals[1]!, author: values.author,
      from: values.from, through: values.through, includeShared: !!values["include-shared"], json: !!values.json };
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw usage(e instanceof Error ? e.message : "Check the command options.");
  }
}

function usage(message: string): CliError {
  return new CliError(EXIT.usage, `${message} Run "cold-open --help" for the options.`);
}
