import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type UserConfig } from "vite";

const controlPlaneHost = process.env.CONTROL_PLANE_HOST ?? "127.0.0.1";
const controlPlanePort = process.env.CONTROL_PLANE_PORT ?? "3000";
const webPort = Number(process.env.WEB_DEV_PORT ?? "5173");

export default defineConfig(({ command }): UserConfig => {
  const config: UserConfig = {
    plugins: [react()],
    server: {
      host: "127.0.0.1",
      port: webPort,
      strictPort: true,
      proxy: {
        "/api": {
          target: `http://${controlPlaneHost}:${controlPlanePort}`,
          changeOrigin: false,
          ws: true,
        },
      },
    },
    build: {
      outDir: "dist",
      sourcemap: false,
    },
  };
  // The linked protocol package ships CommonJS, and linked packages are not
  // pre-bundled by the dev server. Serving it as ESM breaks named runtime
  // imports (for example ACTIVE_TASK_STATUSES) and blanks the app, so the dev
  // server resolves the package to its TypeScript source instead. The
  // production build keeps using the published entry and is unaffected.
  if (command === "serve") {
    config.resolve = {
      alias: {
        "@agent-in-box/protocol": fileURLToPath(
          new URL("../../packages/protocol/src/index.ts", import.meta.url),
        ),
      },
    };
  }
  return config;
});
