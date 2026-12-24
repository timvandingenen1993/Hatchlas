import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Keep the test runner independent from Tailwind's optional native oxide binding.
// The application build still uses the full Vite configuration.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // The render tests take seconds, and several times that on a busy machine.
    testTimeout: 60_000,
  },
});
