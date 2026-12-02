import { _electron as electron } from 'playwright';
const [root, profile, file] = process.argv.slice(2);
const app = await electron.launch({ args: [root, `--user-data-dir=${profile}`, file], env: { ...process.env, HOME: process.env.HOME } });
await new Promise(r => setTimeout(r, 6000));
for (const w of app.windows()) {
  const info = await w.evaluate(() => ({ title: document.title, name: window.__app?.session?.name, path: window.__app?.session?.path, dirty: window.__app?.session?.dirty, modal: window.__app?.ui?.modal ?? null, text: document.querySelector('.editor-pm')?.innerText.slice(0, 60) })).catch((e) => String(e));
  console.log(JSON.stringify(info));
}
await app.close();
