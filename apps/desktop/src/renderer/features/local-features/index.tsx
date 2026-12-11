import { useEffect, useState } from "react";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop } from "../../core/platform.ts";
import { AI_CHANNELS, PROVIDER_LABELS, type AiStatus } from "../../../shared/channels/ai.ts";
import { DICTATION } from "../../../shared/channels/dictation.ts";
import { TABLE_READ } from "../../../shared/channels/table-read.ts";

import { openAiSetup } from "../assistant/setup.ts";
import { VoicePacks } from "./voice-packs.tsx";

function LocalFeatures(){
  const [ai,setAi]=useState<AiStatus|null>(null),[speech,setSpeech]=useState<unknown>(null);
  const [error,setError]=useState("");
  const refresh=async()=>{
    setError("");const results=await Promise.allSettled([desktop.invoke<AiStatus>(AI_CHANNELS.status),desktop.invoke(DICTATION.status)]);
    const [a,s]=results;if(a.status==="fulfilled")setAi(a.value);if(s.status==="fulfilled")setSpeech(s.value);
    const errors=results.filter((x):x is PromiseRejectedResult=>x.status==="rejected");if(errors.length)setError(errors.map((x)=>errorMessage(x.reason)).join(" · "));
  };
  useEffect(()=>{void refresh();},[]);
  return <div className="local-features"><p>Writing, saving and ordinary exports work without an AI account. These optional tools run locally unless you choose a cloud provider in Settings &gt; AI.</p>
    <h3>Table-read voices</h3><VoicePacks/>
    <h3>Draft formatting and dictation</h3><p>Format Draft and dictation use your selected AI model when one is set up, otherwise the local formatting model. Choose Only a model on this {desktop.platform === "win32" ? "PC" : "Mac"} under Dictation to keep formatting local. Microphone access is needed only for recording, not for formatting pasted text.</p>
    <button className="button" onClick={()=>app.openModal("workspace.settings",{section:"modelManager"})}>Download / manage formatting model</button><button className="button" onClick={()=>app.openModal("workspace.settings",{section:"dictation"})}>Configure formatter and microphone</button>
    <details><summary>Speech-helper diagnostic status</summary><pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{speech?JSON.stringify(speech,null,2):"Not available"}</pre></details>
    <h3>Optional AI analysis</h3>{ai?(()=>{
      const active=ai.active.provider;
      const ready=ai.providers.find((p)=>p.provider===active)?.ready;
      const detail=ready
        ?"Provider reports ready. Individual requests can still fail or reach usage limits."
        :active==="ollama"
          ? desktop.platform === "win32" ? "For local AI, install and start Ollama for Windows." : "Local AI is optional and Ollama is not running on this Mac yet. Writing works without it; choose Set up AI… if you want local or cloud AI."
          :active==="chatgpt"
            ?"This provider is not currently ready. Sign-in alone does not enable an unavailable integration."
            :"This provider is not currently ready. Add an API key in Settings > AI or choose Set up AI…";
      return <><p>Selected provider: {PROVIDER_LABELS[active]}</p><p>{detail}</p></>;
    })():<p>Provider status unavailable.</p>}
    <button className="button" onClick={openAiSetup}>Set up AI…</button>
    {error&&<p role="alert">{error}</p>}<div className="preference-actions"><button className="button" onClick={()=>void refresh()}>Refresh readiness</button><button className="button" onClick={()=>void desktop.invoke(TABLE_READ.clearCache).then(()=>refresh(),(e)=>setError(errorMessage(e)))}>Clear generated speech cache</button></div>
    <p>Clearing speech cache does not remove model weights. Apart from formatting, which follows Format with under Dictation, nothing automatically switches from local to cloud.</p>
  </div>;
}
const feature:Feature={id:"local-features",commands:[{id:"localFeatures.open",label:"Local Features and Model Readiness…",menu:"Tools",group:"settings",run:(a)=>a.openModal("workspace.settings",{section:"localFeatures"})}],settings:[{id:"localFeatures",title:"Local features",order:20,component:LocalFeatures}]};
export default feature;
