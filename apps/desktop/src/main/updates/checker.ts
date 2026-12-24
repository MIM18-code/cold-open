// When to look for a newer version and what to say about it. No Electron in here, so tests can run it.
import { AUTOMATIC_UPDATES, type UpdateCheckResult, type UpdateNotice, type UpdateState } from "../../shared/channels/updates.ts";
import { compareVersions, fetchNewestRelease, isVersion, releaseTitle, releaseUrl, versionLabel, WEBSITE, type Release } from "./releases.ts";

const DAY = 24 * 60 * 60 * 1000;
// The main process's own settings (see MAIN_OWNED_PREFIXES).
const LAST_CHECK = "updateCheck.lastAt";
const FOUND = "updateCheck.found";
const SKIPPED = "updateCheck.skipped";

export interface UpdateCheckerDeps {
  current: string;
  settings: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void };
  request: typeof fetch;
  homebrew(): boolean;
  changed(notice: UpdateNotice | null): void;
  now?(): number;
}

export class UpdateChecker {
  private running: Promise<UpdateCheckResult> | undefined;
  private readonly deps: UpdateCheckerDeps;

  constructor(deps: UpdateCheckerDeps) { this.deps = deps; }

  /** The newer version an earlier check found. It is kept in settings, so quitting does not lose the notice. */
  private found(): Release | null {
    const saved = this.deps.settings.get<Partial<Release>>(FOUND);
    if (!saved || typeof saved !== "object" || !isVersion(saved.version) || !isVersion(this.deps.current)) return null;
    if (compareVersions(saved.version, this.deps.current) <= 0) return null;
    const title = releaseTitle(saved.title, saved.version);
    return { version: saved.version, ...(title ? { title } : {}) };
  }

  private notice(release: Release): UpdateNotice {
    return { ...release, label: versionLabel(release.version), homebrew: this.deps.homebrew() };
  }

  /** What the status bar shows: a newer version the writer has not skipped. */
  private visible(): UpdateNotice | null {
    const found = this.found();
    return found && this.deps.settings.get(SKIPPED) !== found.version ? this.notice(found) : null;
  }

  state(): UpdateState {
    return { current: versionLabel(this.deps.current), update: this.visible() };
  }

  /** Ask GitHub now. A check the writer asked for also reports a version they skipped earlier. */
  check(): Promise<UpdateCheckResult> {
    return this.running ??= this.run().finally(() => { this.running = undefined; });
  }

  private async run(): Promise<UpdateCheckResult> {
    try {
      this.deps.settings.set(LAST_CHECK, (this.deps.now ?? Date.now)());
      const newest = await fetchNewestRelease(this.deps.request);
      if (!newest || !isVersion(this.deps.current)) return { status: "failed" };
      this.deps.settings.set(FOUND, newest);
      this.deps.changed(this.visible());
      const found = this.found(), current = versionLabel(this.deps.current);
      return found ? { status: "available", current, update: this.notice(found) } : { status: "current", current };
    } catch {
      return { status: "failed" };
    }
  }

  /** The unattended check: at most once a day, never when turned off, and silent when it fails. */
  async checkIfDue(): Promise<boolean> {
    if (this.deps.settings.get(AUTOMATIC_UPDATES) === false) return false;
    const last = this.deps.settings.get(LAST_CHECK), now = (this.deps.now ?? Date.now)();
    // A time in the future means the clock was set back; waiting for it could mean never checking again.
    if (typeof last === "number" && last <= now && now - last < DAY) return false;
    await this.check();
    return true;
  }

  skip(version: unknown): void {
    if (this.found()?.version !== version) return;
    this.deps.settings.set(SKIPPED, version);
    this.deps.changed(this.visible());
  }

  downloadUrl(): string {
    const found = this.found();
    return found ? releaseUrl(found.version) : WEBSITE;
  }
}
