import type { Feature } from "../../core/app.ts";
import { RhymesPanel } from "./Panel.tsx";
import { RhymeStore } from "./store.ts";
import "./rhymes.css";

const store = new RhymeStore();

function Panel() {
  return <RhymesPanel store={store} />;
}

const feature: Feature = {
  id: "rhymes",
  panels: [{ id: "rhymes", title: "Rhymes", side: "right", order: 45, component: Panel }],
  commands: [
    { id: "rhymes.find", label: "Find Rhymes for Word", menu: "Tools", group: "rhymes",
      run: (a) => { store.takeFromCaret(a); a.setFocusMode(false); a.togglePanel("rhymes", true); store.requestFocus(); } },
  ],
};

export default feature;
