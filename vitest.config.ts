import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/ui/**', 'src/api/server.ts'],
    },
    testTimeout: 30000,
  },
  resolve: {
    alias: {
      '@schema': '/src/schema',
      '@storage': '/src/storage',
      '@ai': '/src/ai',
      '@retrieval': '/src/retrieval',
      '@domain': '/src/domain',
    },
  },
})
