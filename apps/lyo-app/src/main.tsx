import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@lyo/design-tokens/src/generated/tokens.css";
import "@lyo/ui/src/ui.css";

function App() {
  return (
    <main className="ui-shell">
      <h1>Lyo</h1>
      <p>Local-first notes</p>
    </main>
  );
}
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
