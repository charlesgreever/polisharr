import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./App";
import { applyTheme, resolveTheme } from "./theme";
import "@fontsource-variable/geist";
import "./index.css";
import "./lists.css";
import "./decisions.css";
import "./home.css";
import "./operations.css";
import "./settings.css";

applyTheme(resolveTheme());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
