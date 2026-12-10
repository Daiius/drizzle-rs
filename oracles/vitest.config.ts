import { defineConfig } from 'vitest/config'

// Each oracle file talks to one harness process; give the files room.
export default defineConfig({
  test: { testTimeout: 600_000, hookTimeout: 600_000 },
})
