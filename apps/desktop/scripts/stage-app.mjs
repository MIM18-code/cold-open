import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function stageApp(root, stage, manifest, requireLicenses, licenses = join(root, "../../release/licenses-stage/licenses")) {
  const repo = join(root, "../..");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  cpSync(join(root, "dist"), join(stage, "dist"), { recursive: true });
  writeFileSync(join(stage, "package.json"), JSON.stringify({
    name: "cold-open", productName: "Cold Open", version: manifest.version, description: manifest.description,
    license: manifest.license, author: "MindInMotion", type: "module", main: "dist/main/index.js",
  }, null, 2));
  for (const name of ["LICENSE", "COPYRIGHT", "THIRD_PARTY_NOTICES.md"]) if (existsSync(join(repo, name))) cpSync(join(repo, name), join(stage, name));
  // Third-party notices for everything bundled (scripts/prepare-licenses.mjs). A release build must carry them.
  if (existsSync(licenses)) cpSync(licenses, join(stage, "licenses"), { recursive: true });
  else if (requireLicenses) throw new Error("Run node scripts/prepare-licenses.mjs before a release build.");
}
