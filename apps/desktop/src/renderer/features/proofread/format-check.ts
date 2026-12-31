import { plainText, type Pagination, type Script } from "@screenplay/engine";
import type { App } from "../../core/app.ts";
import { messageBox } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { formatFindings } from "./check.ts";
import { ProofreadStore } from "./store.ts";

export const CHECK_FORMAT = "print.checkFormat";

const stores = new WeakMap<App, ProofreadStore>();
export function proofreader(app: App): ProofreadStore {
  let store = stores.get(app);
  if (!store) stores.set(app, store = new ProofreadStore(app));
  return store;
}

/** What the writer already chose to print or export as it is, while the script stays open. */
const accepted = new WeakMap<DocumentSession, Set<string>>();

export function printedParagraphs(pagination: Pagination, pages?: ReadonlySet<string>): Set<string> {
  const ids = new Set<string>();
  for (const page of pagination.pages) {
    if (pages && !pages.has(page.number)) continue;
    for (const line of page.lines) if (!line.generated) ids.add(line.paragraphId);
  }
  return ids;
}

/** Use the export snapshot, never the debounced findings from the last pause in typing. */
export async function confirmFormat(app: App, script: Script, action: "print" | "export", included?: ReadonlySet<string>): Promise<boolean> {
  const session = app.session, modal = app.ui.modal;
  if (session.script() !== script) throw new Error("The draft changed. Check the preview and try again.");
  if (!app.setting(CHECK_FORMAT, true)) return true;
  const store = proofreader(app);
  const ignored = store.ignoredIds();
  const issues = formatFindings(script, included).filter(f => !ignored.has(f.id) && !accepted.get(session)?.has(f.id));
  if (!issues.length) return true;
  const lines = new Map(script.paragraphs.map(p => [p.id, plainText(p.runs).replace(/\s+/g, " ").trim()]));
  const examples = issues.slice(0, 3).map(f => {
    const line = lines.get(f.paragraphId);
    return line ? `“${line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line}”: ${f.message}` : f.message;
  });
  const choice = await messageBox({
    type: "warning",
    message: issues.length === 1 ? "Check one formatting issue?" : `Check ${issues.length} formatting issues?`,
    detail: examples.join("\n"),
    buttons: [action === "print" ? "Print Anyway" : "Export Anyway", "Review in Script", "Cancel"],
    defaultId: 1, cancelId: 2,
  });
  if (choice === 2 || session !== app.session || modal !== app.ui.modal) return false;
  if (choice === 1) {
    store.reviewFormat(included);
    return false;
  }
  if (session.script() !== script) throw new Error(`The draft changed during the format check. Check it again before you ${action}.`);
  if (choice !== 0) return false;
  accepted.set(session, new Set([...accepted.get(session) ?? [], ...issues.map(f => f.id)]));
  return true;
}
