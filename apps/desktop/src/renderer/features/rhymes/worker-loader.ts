/// <reference types="vite/client" />
// Only the browser dynamically loads this file. Node's test loader cannot resolve the Vite ?worker suffix.
import RhymeWorker from "./rhymes.worker.ts?worker";
export { RhymeWorker };
