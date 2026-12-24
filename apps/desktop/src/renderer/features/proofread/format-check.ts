import type { Pagination, Script } from "@screenplay/engine";
import type { App } from "../../core/app.ts";
import { messageBox } from "../../core/platform.ts";
import { formatFindings } from "./check.ts";
import { ProofreadStore } from "./store.ts";

export const CHECK_FORMAT = "print.checkFormat";

const stores = new WeakMap<App, ProofreadStore>();
export function proofreader(app: App): ProofreadStore {
  let store = stores.get(app);
  if (!store) stores.set(app, store = new ProofreadStore(app));
  return store;
}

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
  const issues = formatFindings(script, included).filter(f => !ignored.has(f.id));
  if (!issues.length) return true;
  const examples = new Set(issues.map(f => f.message));
  const choice = await messageBox({
    type: "warning",
    message: issues.length === 1 ? "Check one formatting issue?" : `Check ${issues.length} formatting issues?`,
    detail: [...examples].slice(0, 3).join("\n"),
    buttons: [action === "print" ? "Print Anyway" : "Export Anyway", "Review in Script", "Cancel"],
    defaultId: 1, cancelId: 2,
  });
  if (choice === 2 || session !== app.session || modal !== app.ui.modal) return false;
  if (choice === 1) {
    store.reviewFormat(included);
    return false;
  }
  if (session.script() !== script) throw new Error(`The draft changed during the format check. Check it again before you ${action}.`);
  return choice === 0;
}
