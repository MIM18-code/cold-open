// No file paths or desktop API in the PDF reader. It can ask only for the selected bytes.
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("pdfImport", {
  read: () => ipcRenderer.invoke("pdf:input"),
  finish: (result: unknown) => ipcRenderer.send("pdf:result", result),
});
