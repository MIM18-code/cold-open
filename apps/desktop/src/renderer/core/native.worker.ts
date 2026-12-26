import { packDraft, type CapturedDraft } from "./native-state.ts";

self.onmessage = ({ data }: MessageEvent<CapturedDraft>) => {
  const response = packDraft(data);
  self.postMessage(response, { transfer: [response.state.buffer] });
};
