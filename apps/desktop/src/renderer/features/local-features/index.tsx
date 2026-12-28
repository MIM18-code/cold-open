// Settings for the voices a table read can use. Speech and formatting models have their own sections.
import { useState } from "react";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop } from "../../core/platform.ts";
import { TABLE_READ } from "../../../shared/channels/table-read.ts";
import { VoicePacks } from "./voice-packs.tsx";

function LocalFeatures() {
  const [error, setError] = useState("");
  const [cleared, setCleared] = useState(false);
  const clear = () => {
    setError("");
    setCleared(false);
    void desktop.invoke(TABLE_READ.clearCache).then(() => setCleared(true), (reason) => setError(errorMessage(reason)));
  };
  return <div className="local-features">
    <VoicePacks />
    <button className="button" style={{ marginTop: 10 }} aria-describedby="clear-speech-detail" onClick={clear}>Clear saved speech</button>
    {cleared ? <span className="local-features-done" role="status"> Cleared</span> : null}
    <p id="clear-speech-detail">Deletes cached audio for all scripts. Voice packs stay installed.</p>
    {error ? <p role="alert">{error}</p> : null}
  </div>;
}

const feature: Feature = {
  id: "local-features",
  commands: [{ id: "localFeatures.open", label: "Table Read Voices…", menu: "Tools", group: "listen", run: () => app.openModal("workspace.settings", { section: "localFeatures" }) }],
  settings: [{ id: "localFeatures", title: "Table read voices", order: 20, component: LocalFeatures }],
};
export default feature;
