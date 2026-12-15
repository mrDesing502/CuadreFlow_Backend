import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Redis real para los tests (BullMQ y rate limit no funcionan con mocks): se toma de .env.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['./test/globalSetup.ts'],
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    testTimeout: 20_000,
    hookTimeout: 120_000,
    // Una sola base Mongo/Redis compartida: los archivos corren en serie.
    fileParallelism: false,
  },
});
