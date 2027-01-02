import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { applyThemePreference, getThemePreference } from "./theme";
import "./styles.css";
import "./ui-refinements.css";
import "./design/index.css";

// The saved theme also drives native chrome (title bar, window background),
// so tell the shell once at startup instead of only when the user toggles it.
applyThemePreference(getThemePreference());

// Dropping a file outside the inbox panel must never navigate the window to
// the file:// URL. The inbox drop zone handles its own drop and stops here.
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("drop", (event) => event.preventDefault());

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing #root element");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
