import type { OtherNames, Script } from "@screenplay/engine";
import { useMemo } from "react";

import { useSession } from "../../core/hooks.ts";
import { otherNames } from "./names.ts";

/** Other names of the open script's characters. `script` comes from useScript, which also moves on when only the names change. */
export function useOtherNames(script: Script): OtherNames {
  const session = useSession();
  return useMemo(() => otherNames(session.doc, script.paragraphs), [session, script]);
}
