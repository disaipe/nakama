import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./i18n";
import "./lib/theme";
import { TooltipProvider } from "@/components/ui/tooltip";
import { logUncaughtErrors, writeLog } from "@/lib/log";
import { startWindowFrame } from "@/lib/window-frame";
import { startPluginHost } from "@/plugins/host";
import App from "./App";

logUncaughtErrors();
startWindowFrame();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TooltipProvider>
      <App />
    </TooltipProvider>
  </StrictMode>,
);

startPluginHost().catch((e) => writeLog("error", "app", "plugin host failed to start:", e));
