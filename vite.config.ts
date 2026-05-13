import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: { port: 5173 },
  resolve: {
    alias: {
      '@schema': '/src/schema',
      '@storage': '/src/storage',
      '@ai': '/src/ai',
      '@retrieval': '/src/retrieval',
      '@domain': '/src/domain',
      '@api': '/src/api',
    },
  },
})
