import type { BacklotScript } from "../../../shared/channels/backlot.ts";
import type { DocumentSession } from "../../core/session.ts";

export function backlotScript(session: DocumentSession): BacklotScript {
    return {
        sessionId: session.id,
        path: session.path,
        historyId: session.format === "screenplay" ? session.historyId : null,
        fileHash: session.fileHash,
    };
}
