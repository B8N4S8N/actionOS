// Alternative dev server entry point for Windows and local development
// Configures Vite inline to bypass vite.config.ts path resolution issues

import { createServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';
import { tsImport } from 'tsx/esm/api';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

async function startDevServer() {
  try {
    console.log('Starting Action-OS API and Vite development server...');

    const { createApp } = await tsImport('./server.ts', import.meta.url);
    const app = await createApp({ enableVite: false, serveStatic: false });

    const vite = await createServer({
      root: __dirname,
      configFile: false,
      server: {
        middlewareMode: true,
      },
      appType: 'spa',
      plugins: [
        (await import('@vitejs/plugin-react')).default(),
        (await import('@tailwindcss/vite')).default(),
      ],
      resolve: {
        alias: {
          '@': path.resolve(__dirname, '.'),
        },
      },
      define: {
        'process.env.VITE_CLERK_PUBLISHABLE_KEY': JSON.stringify(
          process.env.VITE_CLERK_PUBLISHABLE_KEY || ''
        ),
      },
    });

    app.use(vite.middlewares);

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Development server running on http://localhost:${PORT}`);
      console.log(`API available at http://localhost:${PORT}/api/health`);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to start development server:', message);
    if (error instanceof Error && error.stack) {
      console.error(error.stack);
    }
    process.exit(1);
  }
}

void startDevServer();
