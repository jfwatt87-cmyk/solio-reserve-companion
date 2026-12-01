import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import OpsDemo from "./OpsDemo";
import "../fonts.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OpsDemo />
  </StrictMode>,
);
