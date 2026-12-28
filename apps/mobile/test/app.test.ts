import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { resolve } from "node:path";

// Which screen App shows as pairings come and go. Hook state is kept per component and key and dropped on unmount, as React does.
const root = resolve(import.meta.dirname, "..");
const native: Record<string, string> = {
  react: `const kept = new Map(), seen = new Set(), path = []; let slots, cursor = 0;
    export function enter(name) { path.push([name, slots, cursor]); const id = path.map(p => p[0]).join("/");
      if (!kept.has(id)) kept.set(id, []); seen.add(id); slots = kept.get(id); cursor = 0; }
    export function leave() { [, slots, cursor] = path.pop();
      if (!path.length) { for (const id of kept.keys()) if (!seen.has(id)) kept.delete(id); seen.clear(); } }
    export function useState(value) { const own = slots, i = cursor++; if (!(i in own)) own[i] = typeof value === "function" ? value() : value;
      return [own[i], next => { own[i] = typeof next === "function" ? next(own[i]) : next; }]; }
    export const useRef = value => useState(() => ({ current: value }))[0];
    export const useEffect = () => {}, useMemo = fn => fn(), useCallback = fn => fn, useContext = c => c.value;
    export const createContext = value => ({ Provider: "Provider", value });`,
  "react/jsx-runtime": `export const Fragment = "Fragment"; export const jsx = (type, props, key) => ({ type, props, key }), jsxs = jsx;`,
  "react-native": `export const View = "View", Text = "Text", Pressable = "Pressable", Image = "Image", TextInput = "TextInput", ScrollView = "ScrollView",
      FlatList = "FlatList", KeyboardAvoidingView = "KeyboardAvoidingView", StatusBar = "StatusBar", ActivityIndicator = "ActivityIndicator";
    export const AppState = {}, Keyboard = {}, Linking = {}, Alert = {}, AccessibilityInfo = {}, PlatformColor = name => name;
    export const PanResponder = { create: () => ({ panHandlers: {} }) };
    export const useColorScheme = () => "dark", useWindowDimensions = () => ({ fontScale: 1 });`,
  "react-native-safe-area-context": `export const SafeAreaProvider = "SafeAreaProvider", SafeAreaView = "SafeAreaView", useSafeAreaInsets = () => ({ top: 0 });`,
  "@expo-google-fonts/courier-prime": `export const useFonts = () => [true], CourierPrime_400Regular = 0, CourierPrime_700Bold = 0,
    CourierPrime_400Regular_Italic = 0, CourierPrime_700Bold_Italic = 0;`,
  "expo-camera": `export const CameraView = "CameraView", useCameraPermissions = () => [null];`,
  "expo-symbols": `export const SymbolView = "SymbolView";`,
  "./src/useRemote": `export const remote = {}; export const useRemote = () => remote;`,
  "./useSpeech": `export const useSpeech = () => ({ phase: "idle" });`,
  "./link-crypto": `export const linkCrypto = {};`,
  "./crypto": `export const sha256 = undefined;`,
  "./folder": `export const phoneFolder = { configured: () => false };`,
  "expo-sqlite": `export const openDatabaseSync = () => ({ execSync() {}, runSync() {}, getFirstSync: () => null, getAllSync: () => [] });`,
};
const result = await build({ stdin: { contents: `export { default as App } from "./App"; export { remote } from "./src/useRemote";
  export { enter, leave } from "react";`, resolveDir: root }, bundle: true, write: false, platform: "node", format: "esm", jsx: "automatic",
  loader: { ".png": "empty" }, plugins: [{ name: "native", setup(b) {
    b.onResolve({ filter: /.*/ }, args => args.path in native ? { path: args.path, namespace: "native" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "native" }, ({ path }) => ({ contents: native[path] }));
  } }] });
const app = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0]!.text).toString("base64"));
type Node = { type: string | ((props: any) => Node); key?: string; props: Record<string, any> };
function nodes(value: any): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== "object") return [];
  if (typeof value.type !== "function") return [value, ...nodes(value.props.children)];
  app.enter(`${value.type.name}:${value.key ?? ""}`);
  try { return nodes(value.type(value.props)); } finally { app.leave(); }
}
const render = () => nodes({ type: app.App, props: {} });
const button = (label: string) => render().find(n => n.type === "Pressable" && n.props.accessibilityLabel === label);
const text = () => render().filter(n => n.type === "Text").map(n => [n.props.children].flat(Infinity).join("")).join("\n");
const pair = { invite: { room: "room" }, remembered: true, legacy: false, expiresAt: Number.MAX_SAFE_INTEGER };
const take = { id: "receipt-123456789", room: "", kind: "note", text: "Nora keeps the lamp lit.", scene: "", created: Date.now(), outcome: "pending" };

test("with no Mac paired, the waiting line opens the saved notes, and Disconnect goes on to the pairing screen", () => {
  Object.assign(app.remote, { pair: null, ready: true, takes: [], rows: [], people: { title: "", writers: [], cursor: null, offset: 0 },
    status: "Connecting", refused: "", error: "", note() {}, scan: async () => {} });
  assert.ok(button("Dictate a note"), "a new install opens on the note");
  assert.equal(button("Activity"), undefined, "and offers no empty list");

  app.remote.takes = [take];
  button("1 note is waiting for your Mac.")!.props.onPress();
  assert.match(text(), /Nora keeps the lamp lit\./);
  assert.ok(render().some(n => n.props.selectable), "it can be copied");
  button("Note")!.props.onPress();
  // Text sent through a pairing that has since ended is kept too.
  app.remote.takes = [{ ...take, room: "gone", kind: "dictation" }];
  button("Activity")!.props.onPress();
  assert.match(text(), /Nora keeps the lamp lit\.\nEarlier pairing · .*\nThis pairing has ended/);
  button("Note")!.props.onPress();

  app.remote.pair = pair;
  assert.ok(button("Dictate a note"));
  app.remote.pair = null;
  assert.match(text(), /Pair with your Mac/);
  app.remote.pair = { ...pair, invite: { room: "next" } };
  assert.ok(button("Dictate a note"), "a new pairing opens on the note again");
});
