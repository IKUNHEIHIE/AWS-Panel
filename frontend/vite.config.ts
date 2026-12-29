import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    chunkSizeWarningLimit: 1200,
    // Keep the login form and management routes lazy. Merge small shared
    // modules to avoid a separate request for each icon and helper.
    rollupOptions: { output: { experimentalMinChunkSize: 96 * 1024 } },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
    },
  },
});
