import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "^/ops/": {
        target: "http://127.0.0.1:" + (process.env.LOCAL_PORT ?? 4317),
        changeOrigin: true,
      },
      "/overview": "http://127.0.0.1:4317",
      "/checkout": "http://127.0.0.1:4317",
      "/provision": "http://127.0.0.1:4317",
      "/issue": "http://127.0.0.1:4317",
      "/revoke": "http://127.0.0.1:4317",
      "/inspect": "http://127.0.0.1:4317",
      "/replay": "http://127.0.0.1:4317",
      "/tenant": "http://127.0.0.1:4317",
      "/auth": "http://127.0.0.1:4317",
      "/team": "http://127.0.0.1:4317",
      "/plans": "http://127.0.0.1:4317",
      "/subscribe": "http://127.0.0.1:4317",
      "/portal": "http://127.0.0.1:4317",
      "/alerts": "http://127.0.0.1:4317",
      "/environments": "http://127.0.0.1:4317",
      "/sources": "http://127.0.0.1:4317",
      "/replica": "http://127.0.0.1:4317",
      "/metrics": "http://127.0.0.1:4317",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
