import "./instrument";
import * as Sentry from "@sentry/react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";

const CrashFallback = (
  <div dir="rtl" className="flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center">
    <p className="text-lg font-semibold">משהו השתבש</p>
    <button
      type="button"
      onClick={() => window.location.reload()}
      className="rounded-md bg-primary px-4 py-2 text-primary-foreground"
    >
      רענן את הדף
    </button>
  </div>
);

createRoot(document.getElementById("root")!).render(
  <Sentry.ErrorBoundary fallback={CrashFallback}>
    <App />
  </Sentry.ErrorBoundary>,
);

// Register the service worker (PWA install + Web Push). Deferred to `load` so it
// never competes with the initial render.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((err) => {
      console.error("Service worker registration failed:", err);
    });
  });
}
