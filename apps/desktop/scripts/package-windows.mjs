// Unsigned x64 test installer. Keep Apple release credentials and the Mac staging directory out of this build.
import { Arch, build, Platform } from "electron-builder";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prepareLicenses } from "../../../scripts/prepare-licenses.mjs";
import { releaseFuses } from "./fuses.mjs";
import { stageApp } from "./stage-app.mjs";

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Build on Windows with x64 Node.");
if (process.env.SCREENPLAY_RELEASE === "1") throw new Error("Windows release signing is not configured.");
const root = join(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const output = join(root, "release", "windows");
const stage = join(output, ".stage");
const notices = join(output, ".notices");
await prepareLicenses(notices, { windows: true });
stageApp(root, stage, manifest, true, join(notices, "licenses"));

await build({
  targets: Platform.WINDOWS.createTarget(["nsis"], Arch.x64),
  projectDir: stage,
  publish: "never",
  config: {
    appId: "tv.mindinmotion.inklot",
    productName: "Cold Open",
    electronVersion: manifest.devDependencies.electron,
    artifactName: "ColdOpen-${version}-windows-x64-setup.${ext}",
    directories: { output, buildResources: join(root, "build") },
    files: ["dist/**", "!dist/windows/**", "!dist/**/*.map", "package.json", "LICENSE", "COPYRIGHT", "THIRD_PARTY_NOTICES.md", "licenses/**"],
    extraResources: [{ from: join(stage, "dist/windows/speech-helper.exe"), to: "speech-helper.exe" }],
    asar: true,
    npmRebuild: false,
    electronFuses: releaseFuses,
    win: { icon: join(root, "build/icon-1024.png"), signExecutable: false },
    nsis: {
      oneClick: true, perMachine: false, runAfterFinish: false,
      include: join(root, "windows/associations.nsh"),
    },
  },
});
