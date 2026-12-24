import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./i18n";
import "./lib/theme";
import { TooltipProvider } from "@/components/ui/tooltip";
import { logUncaughtErrors, writeLog } from "@/lib/log";
import { startAnimationClock } from "@/lib/animation-clock";
import { startRendering } from "@/lib/rendering";
import { startWindowFrame } from "@/lib/window-frame";
import { startFileDrop } from "@/file-page/drop";
import { startPluginHost } from "@/plugins/host";
import { installTextUndo } from "@nakama/plugin-api/ui";
import App from "./App";

logUncaughtErrors();
startWindowFrame();
startRendering();
startAnimationClock();
startFileDrop();
installTextUndo();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TooltipProvider>
      <App />
    </TooltipProvider>
  </StrictMode>,
);

startPluginHost().catch((e) => writeLog("error", "app", "plugin host failed to start:", e));
