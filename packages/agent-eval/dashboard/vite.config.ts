import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [react()],
	server: {
		port: 5191,
		proxy: {
			"/api": "http://127.0.0.1:8791",
			"/events": { target: "http://127.0.0.1:8791", ws: false },
		},
	},
	build: { outDir: "dist", sourcemap: false },
});
