import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv, Plugin } from 'vite';
import { handleApiRoute } from './src/server/apiRouter.ts';

function apiServerPlugin(): Plugin {
  return {
    name: 'tinpath-api-server',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url && req.url.startsWith('/api/')) {
          const handled = await handleApiRoute(req, res);
          if (handled) return;
        }
        next();
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const fileEnv = loadEnv(mode, process.cwd(), '');
  const backendEnvKeys = [
    'SUPABASE_URL',
    'SUPABASE_ANON_KEY',
    'JUDGE0_API_URL',
    'JUDGE0_API_KEY',
    'JUDGE0_NETWORK_ISOLATION_CONFIRMED',
    'JUDGE0_CANCEL_SUBMISSIONS',
    'CODE_EXECUTION_REDIS_REST_URL',
    'CODE_EXECUTION_REDIS_REST_TOKEN',
    'CODE_EXECUTION_TRUSTED_PROXY_IPS',
  ];
  for (const key of backendEnvKeys) {
    if (!process.env[key] && fileEnv[key]) process.env[key] = fileEnv[key];
  }

  return {
    plugins: [react(), tailwindcss(), apiServerPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      chunkSizeWarningLimit: 700,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules')) {
              if (id.includes('react') || id.includes('react-dom')) {
                return 'vendor-react';
              }
              if (id.includes('firebase')) {
                return 'vendor-firebase';
              }
              if (id.includes('@supabase')) {
                return 'vendor-supabase';
              }
              if (id.includes('lucide-react')) {
                return 'vendor-icons';
              }
              if (id.includes('motion') || id.includes('canvas-confetti')) {
                return 'vendor-motion';
              }
            }
          },
        },
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
