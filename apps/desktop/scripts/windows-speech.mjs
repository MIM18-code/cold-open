import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export function buildSpeech(root) {
  const framework = join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319");
  const output = join(root, "dist", "windows", "speech-helper.exe");
  mkdirSync(join(root, "dist", "windows"), { recursive: true });
  execFileSync(join(framework, "csc.exe"), [
    "/nologo", "/target:exe", "/platform:x64", "/optimize+", "/out:" + output,
    "/reference:" + join(framework, "WPF", "System.Speech.dll"),
    "/reference:System.Web.Extensions.dll", join(root, "windows", "Speech.cs"),
  ], { stdio: "inherit" });
}
