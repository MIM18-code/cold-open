// The update check: what the main process tells the page about a newer Cold Open.
export const UPDATES = {
  /** The newer version found so far, if any. Returns UpdateState. */
  state: "updates:state",
  /** Ask GitHub now. Returns UpdateCheckResult. */
  check: "updates:check",
  /** Stop showing the notice for the version it names. */
  skip: "updates:skip",
  /** Open the found version's download page in the browser. The main process builds the address. */
  openDownload: "updates:open-download",
  /** main → renderer: the notice appeared or went away. Payload: UpdateNotice | null. */
  changed: "updates:changed",
} as const;

/** Setting: ask once a day on its own. On unless the writer turns it off. */
export const AUTOMATIC_UPDATES = "updates.automatic";

export const HOMEBREW_UPGRADE = "brew upgrade --cask cold-open";

export interface UpdateNotice {
  /** "0.1.0-beta.43" */
  version: string;
  /** "0.1.0 beta 43" */
  label: string;
  /** The release's own name, plain text, only when it says more than the version. */
  title?: string;
  /** Homebrew has this app installed, so it should do the upgrade. */
  homebrew: boolean;
}

export interface UpdateState {
  /** The running version, for display. */
  current: string;
  update: UpdateNotice | null;
}

export type UpdateCheckResult =
  | { status: "available"; current: string; update: UpdateNotice }
  | { status: "current"; current: string }
  | { status: "failed" };
