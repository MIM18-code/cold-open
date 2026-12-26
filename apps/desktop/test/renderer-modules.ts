// Bundled dialog tests stub React and the app. Load the real native-file dependencies
// and share the test process's engine and Yjs instances with the renderer.
import * as chacha from "@noble/ciphers/chacha.js";
import * as utils from "@noble/ciphers/utils.js";
import * as engine from "@screenplay/engine";
import * as array from "lib0/array";
import * as buffer from "lib0/buffer";
import * as diff from "lib0/diff";
import * as yjs from "yjs";

export const rendererModules: Readonly<Record<string, unknown>> = {
  "@screenplay/engine": engine,
  "@noble/ciphers/chacha.js": chacha,
  "@noble/ciphers/utils.js": utils,
  "lib0/array": array,
  "lib0/buffer": buffer,
  "lib0/diff": diff,
  yjs,
};
