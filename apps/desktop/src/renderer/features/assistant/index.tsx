// The Ask panel (a chat about the script and, when a Backlot project is chosen, the production) and the AI
// section of Settings. Quick actions send nothing until clicked; the assistant never speaks unprompted.
import type { App, Feature } from "../../core/app.ts";
import { ErrorBoundary } from "../../shell/ErrorBoundary.tsx";
import { AssistantPanel, focusQuestion, getChat } from "./Panel.tsx";
import { AiSettings } from "./Settings.tsx";
import { AiSetup } from "./Setup.tsx";
import { openAiSetup, withAi } from "./setup.ts";
import "./assistant.css";

const askAbout = (kind: "notes" | "summarize" | "continuity") => (app: App) => {
  app.togglePanel("assistant", true);
  void withAi(() => void getChat().quick(kind, { backlot: true }), undefined, getChat());
};

const AiSection = () => <ErrorBoundary name="AI settings"><AiSettings /></ErrorBoundary>;

const feature: Feature = {
  id: "assistant",
  panels: [{ id: "assistant", title: "Ask", side: "right", order: 60, component: AssistantPanel, focus: focusQuestion }],
  commands: [
    { id: "ai.setup", label: "Set Up AI…", menu: "Tools", group: "ai", run: openAiSetup },
    { id: "assistant.open", label: "Ask About the Script", menu: "Tools", group: "ai", run: (app) => {
      const opening = app.ui.rightPanel !== "assistant" || !!app.ui.focusMode;
      if (opening) app.setFocusMode(false);
      app.togglePanel("assistant", opening);
      if (opening) focusQuestion();
    } },
    { id: "assistant.notes", label: "Notes on This Scene", menu: "Tools", group: "ai", run: askAbout("notes") },
    { id: "assistant.summarize", label: "Summarize This Scene", menu: "Tools", group: "ai", run: askAbout("summarize") },
    { id: "assistant.continuity", label: "Find Continuity Issues", menu: "Tools", group: "ai", run: askAbout("continuity") },
  ],
  settings: [{ id: "ai", title: "AI", order: 40, component: AiSection }],
  modals: [{
    id: "ai.setup", width: 560, component: AiSetup,
    title: (purpose) => typeof purpose === "string" && purpose ? `Set Up AI for ${purpose}` : "Set Up AI",
  }],
};

export default feature;
