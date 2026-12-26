// The command line: `cold-open export <script> --pdf out.pdf`. No Electron in here, so it can be tested in Node.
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

export type Command = { kind: "help" } | { kind: "version" } | { kind: "export"; options: ExportOptions };

export const USAGE = `Usage: cold-open export <script> [--pdf FILE] [--fdx FILE] [--fountain FILE] [options]

Converts a screenplay (.fdx, .fountain, .screenplay) without opening a window. Give at least one output.
The PDF comes from the same exporter as File > Export PDF….

Outputs:
  --pdf FILE              PDF with the printing settings below
  --fdx FILE              Final Draft
  --fountain FILE         Fountain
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

Other:
  --json                  Print the result as one JSON object on stdout
  --version               Print the version
  -h, --help              Print this help

Exit codes:
  0  done
  1  export failed
  2  bad command line
  3  the input can't be read or opened
  4  an output exists (use --force) or can't be written
  5  characters Courier can't print, with --no-system-fonts
  6  the script can't be delivered as it is (duplicate scene numbers, no revised pages)

Export leaves settings, recent files and open windows alone.

cold-open mcp       Connect a local AI app over stdio. First enable Tools > AI Apps in one script.
`;

const SIDES: readonly SceneNumberSide[] = ["both", "left", "right", "none"];
const PAPERS: readonly Paper[] = ["letter", "a4"];

/**
 * The arguments after the program (and, from source, after the app folder), when they ask for the command line;
 * otherwise null and the app starts as usual. `export`, `mcp` and `help` must come first; `--help` and `--version` count
 * only on their own, so a Finder launch with switches still opens the app.
 */
export function cliArguments(argv: readonly string[], packaged: boolean): string[] | null {
  const args = argv.slice(packaged ? 1 : 2);
  // Chromium switches (--user-data-dir=…, --inspect) may come before the command.
  const first = args.findIndex((arg) => !arg.startsWith("-"));
  if (first >= 0 && (args[first] === "export" || args[first] === "help" || args[first] === "mcp")) return args.slice(first);
  if (args.length === 1 && ["--help", "-h", "--version"].includes(args[0]!)) return args;
  return null;
}

/** Parse `cliArguments`. Throws CliError(EXIT.usage) with a message that says what to fix. */
export function parseCommand(args: readonly string[]): Command {
  const [command, ...rest] = args;
  if (command === "help" || command === "--help" || command === "-h") return { kind: "help" };
  if (command === "--version") return { kind: "version" };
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
  if (!options.pdf && !options.fdx && !options.fountain) throw usage("Give at least one output: --pdf, --fdx or --fountain.");
  return { kind: "export", options };
}

function usage(message: string): CliError {
  return new CliError(EXIT.usage, `${message} Run "cold-open --help" for the options.`);
}
