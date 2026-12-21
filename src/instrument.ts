import * as Sentry from "@sentry/react";

// Error reporting for the live site only (off in dev and tests).
// No session replay, tracing or user data: customer names/phones are on screen.
if (import.meta.env.PROD) {
  Sentry.init({
    // Public value (project tal-hermon), safe in the client bundle.
    dsn: "https://0c09b6c18b0d5a06b135ce705f0f7184@o4509500768583680.ingest.de.sentry.io/4512640301989968",
  });
}
