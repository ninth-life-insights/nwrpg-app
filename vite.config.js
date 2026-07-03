import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')

  return {
    plugins: [
      react(),
      VitePWA({
        strategies: 'injectManifest',
        srcDir: 'src',
        filename: 'sw.js',
        registerType: 'autoUpdate',
        injectRegister: false,
        manifest: false,
        injectManifest: {
          globPatterns: ['**/*.{js,css,html,ico,png,jpg,jpeg,svg,woff,woff2}'],
          maximumFileSizeToCacheInBytes: 5_000_000,
        },
        // Serve the service worker in dev too, so push subscribe + the push
        // handler are testable on localhost. Dev-only — production builds emit
        // the real SW regardless of this flag.
        devOptions: {
          enabled: true,
          type: 'module',
        },
      }),
    ],
    server: {
      proxy: {
        '/api/anthropic': {
          target: 'https://api.anthropic.com',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/anthropic/, '/v1/messages'),
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq) => {
              proxyReq.setHeader('x-api-key', env.ANTHROPIC_API_KEY);
              proxyReq.removeHeader('origin');
              // The client now sends a Firebase ID token for the prod proxy's
              // auth check; strip it here so it isn't forwarded to Anthropic.
              proxyReq.removeHeader('authorization');
            });
          }
        }
      }
    }
  }
})
