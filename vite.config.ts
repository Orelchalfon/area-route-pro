import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { componentTagger } from "lovable-tagger";
import { visualizer } from "rollup-plugin-visualizer";
import { sentryVitePlugin } from "@sentry/vite-plugin";

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  // Source maps only when they can be uploaded to Sentry (then deleted from dist), so they
  // are never served publicly. "hidden" = not referenced from the bundle.
  build: { sourcemap: process.env.SENTRY_AUTH_TOKEN ? "hidden" : false },
  server: {
    host: "::",
    port: 8080,
    hmr: {
      overlay: false,
    },
  },
  plugins: [
    react(),
    tailwindcss(),
    mode === "development" && componentTagger(),
    mode === "analyze" &&
      visualizer({
        filename: "dist/bundle-analysis.html",
        gzipSize: true,
        brotliSize: true,
        template: "treemap",
      }),
    // Last plugin. Uploads source maps when SENTRY_AUTH_TOKEN is set (Netlify, or
    // .env.sentry-build-plugin locally); without it the build only warns.
    sentryVitePlugin({
      org: "cigm",
      project: "tal-hermon",
      authToken: process.env.SENTRY_AUTH_TOKEN,
      sourcemaps: { delete: true },
      telemetry: false,
    }),
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
    dedupe: ["react", "react-dom", "react/jsx-runtime"],
  },
}));
