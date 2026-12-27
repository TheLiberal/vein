import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./control-plane/schema.ts",
  out: "./control-plane/drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url:
      process.env.DATABASE_URL ??
      process.env.LOCAL_DATABASE_URL ??
      "postgres://vein:vein@127.0.0.1:5434/vein_cloud",
  },
});
