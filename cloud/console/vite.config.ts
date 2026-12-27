import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

const localApi = {
  target: "http://127.0.0.1:4317",
  changeOrigin: true,
  headers: {
    origin: "http://127.0.0.1:4317",
  },
};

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
      "/overview": localApi,
      "/checkout": localApi,
      "/provision": localApi,
      "/issue": localApi,
      "/revoke": localApi,
      "/inspect": localApi,
      "/replay": localApi,
      "/tenant": localApi,
      "/auth": localApi,
      "/team": localApi,
      "/plans": localApi,
      "/subscribe": localApi,
      "/portal": localApi,
      "/alerts": localApi,
      "/environments": localApi,
      "/sources": localApi,
      "/replica": localApi,
      "/metrics": localApi,
      "/ops": localApi,
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
