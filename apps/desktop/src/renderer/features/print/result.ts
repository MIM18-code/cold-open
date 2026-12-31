import type { PrintResult } from "../../../shared/channels/print.ts";
import { app } from "../../core/app.ts";

/** Say what became of a print job. The writer knows about one they cancelled. */
export function reportPrint(result: PrintResult): void {
  if (result.printed) app.toast("Sent to the printer.", "success");
  else if (result.reason === "Invalid printer settings") app.toast("Printing failed. Check the printer's settings.", "error");
  else if (result.reason && result.reason !== "cancelled" && result.reason !== "test") app.toast("Printing failed.", "error");
}
