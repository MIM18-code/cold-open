/** Only the selected window answers these requests. Never pass a path, raw document or editor object. */
export const AI_APPS = {
  config: "ai-apps:config", start: "ai-apps:start", stop: "ai-apps:stop",
  request: "ai-apps:request", reply: "ai-apps:reply", state: "ai-apps:state",
} as const;

export type LinkState = "off" | "waiting" | "connected";
export type Reply = { data: Record<string, unknown> } | { error: string };
export const MAX_PARAGRAPH = 6000;
