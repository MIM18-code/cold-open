// File > Save as Template…: the writer's own templates, in userData/Templates.
import { join } from "node:path";

import { TEMPLATES } from "../../shared/channels/templates.ts";
import type { ServiceContext } from "../context.ts";
import { TemplateStore } from "../templates/store.ts";

export function register(ctx: ServiceContext): void {
  const store = new TemplateStore(join(ctx.paths.userData, "Templates"));
  ctx.handle(TEMPLATES.list, () => store.list());
  ctx.handle(TEMPLATES.read, (_event, name: unknown) => store.read(name));
  ctx.handle(TEMPLATES.save, (_event, name: unknown, data: unknown, replace: unknown) => store.save(name, data, replace));
  ctx.handle(TEMPLATES.rename, (_event, from: unknown, to: unknown) => store.rename(from, to));
  ctx.handle(TEMPLATES.remove, (_event, name: unknown) => store.remove(name));
}
