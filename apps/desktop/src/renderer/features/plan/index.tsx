import { app, type Feature } from "../../core/app.ts";
import { useApp, useSetting } from "../../core/hooks.ts";
import { PLAN_VIEW, plans, showBesideScript } from "./choices.ts";
import "./plan.css";

// Use the actual views. There is only one editor, one history and one set of dirty fields to flush on Save.
function Plan() {
  const views = useApp(a => a.views);
  const [choice, choose] = useSetting<string>(PLAN_VIEW, "cards");
  const choices = plans.flatMap(id => views.filter(view => view.id === id));
  const current = choices.find(v => v.id === choice) ?? choices[0];
  if (!current) return null;
  const View = current.component;
  return <section className="plan-beside" aria-label="Plan beside script">
    <div className="plan-switcher">
      <div className="segmented" role="group" aria-label="Planning view">
        {choices.map(v => <button key={v.id} type="button" aria-pressed={v === current} className={v === current ? "on" : ""}
          onClick={() => choose(v.id)}>{v.title}</button>)}
      </div>
      <button className="icon-button" type="button" title={`Open ${current.title} in the main view`}
        aria-label={`Expand ${current.title}`} onClick={() => app.setView(current.id)}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2 7V2h5M9 14h5V9M2 2l4 4m4 4 4 4" />
        </svg>
      </button>
    </div>
    <View />
  </section>;
}

const feature: Feature = {
  id: "plan",
  panels: [{ id: "plan", title: "Plan", side: "right", order: 65, component: Plan, requiresScript: true }],
  commands: [],
  activate(a) {
    for (const id of plans) {
      const view = a.viewFor(id);
      if (view) feature.commands!.push({
        id: `plan.${id}`, label: `Show ${view.title} Beside Script`, menu: "View", group: "planning",
        run: (a) => showBesideScript(a, id),
      });
    }
  },
};

export default feature;
