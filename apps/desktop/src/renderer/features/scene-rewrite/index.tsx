import type { TextPosition } from "@screenplay/engine";
import { REWRITE, type RewriteRequest } from "../../../shared/channels/scene-rewrite.ts";
import type { App, Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { encodeNative } from "../../core/fileformat.ts";
import { desktop, isDesktop } from "../../core/platform.ts";
import { isClosing } from "../file/index.tsx";
import { announceEdit } from "../format-draft/announce.ts";
import { recordVersion } from "../history/index.tsx";
import { revealScene } from "../navigator/structure-data.ts";
import { normalizeSmartLists } from "../writer-preferences/index.tsx";
import { applyRewrite, beginRewrite, rewriteHeading, SceneChangedError, type RewriteAnswer, type RewriteTarget } from "./model.ts";

const targets = new Map<number, RewriteTarget>();

function canRewrite(a: App): boolean {
  return !a.session.readOnly && !a.ui.modal && a.ui.view === "script" && !!a.editor &&
    !!rewriteHeading(a.session.doc, a.editor.currentParagraphId());
}

async function openRewrite(a: App) {
  a.flushPending();
  const session = a.session;
  const heading = rewriteHeading(session.doc, a.editor?.currentParagraphId() ?? null);
  if (!heading) throw new Error("Place the cursor in the scene you want to rewrite.");
  const { seed, target } = beginRewrite(session, heading.id, normalizeSmartLists(session.doc.meta.get("editor.smartType.v1")));
  const id = await desktop.invoke<number>(REWRITE.open, seed);
  targets.set(id, target);
}

const feature: Feature = {
  id: "scene-rewrite",
  commands: isDesktop ? [
    { id: "scenes.rewrite", label: "Rewrite Scene in New Window", menu: "Script", group: "structure", enabled: canRewrite, run: openRewrite },
  ] : [],
  activate(a) {
    if (!isDesktop) return;
    desktop.on(REWRITE.closed, id => targets.delete(id as number));
    desktop.on(REWRITE.apply, (id, request) => {
      const target = targets.get(id as number);
      let end: TextPosition;
      try {
        if (!target) throw new Error("This rewrite is no longer connected. Save it separately.");
        if (isClosing() || a.ui.modal || a.ui.paletteOpen) throw new Error("Finish the open dialog in the original script, then try again.");
        a.flushPending();
        const s = a.session;
        const history = s.format === "screenplay" && s.path && a.setting("history.automatic", true) && s.historyId;
        const before = history ? encodeNative(s.doc, s.name, history) : null;
        end = applyRewrite(s, target, request as RewriteRequest);
        if (before && history) {
          void recordVersion(history, "Before scene rewrite", before).catch(error => {
            a.toast(`Scene updated, but Draft History couldn't keep the previous version. ${errorMessage(error)}`, "error");
          });
        }
      } catch (error) {
        const answer: RewriteAnswer = error instanceof SceneChangedError ? { changed: error.comparison } : errorMessage(error);
        void desktop.invoke(REWRITE.result, id, answer);
        return;
      }
      targets.delete(id as number);
      void desktop.invoke(REWRITE.result, id, null);
      revealScene(end.paragraphId, end.offset);
      a.editor?.focus();
      announceEdit("scene-rewrite.applied", "Scene updated. Undo restores the original.");
    });
    let editor = a.editor, enabled = canRewrite(a);
    const check = () => {
      const next = canRewrite(a);
      if (enabled !== next) { enabled = next; a.refreshMenu(); }
    };
    let off = editor?.onSelectionChange(check);
    a.subscribe(() => {
      if (a.editor !== editor) {
        off?.();
        editor = a.editor;
        off = editor?.onSelectionChange(check);
      }
      check();
    });
  },
};

export default feature;
