import { errorMessage } from "../../core/errors.ts";
import type { reviewSnapshot } from "../../core/draft-snapshot.ts";
import { checkRejection, type Rejection } from "./model.ts";

type Request = ReturnType<typeof reviewSnapshot> & { check: Rejection };

self.onmessage = ({ data: { base, update, check } }: MessageEvent<Request>) => {
  try {
    checkRejection(base ? [base, update] : update, check);
    self.postMessage(true);
  } catch (error) {
    self.postMessage(errorMessage(error));
  }
};
