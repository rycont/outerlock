import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
    // vitest ships its own copy of vite, so the plugin's type is vite's while
    // this config's is vitest's; the plugin itself is the same object.
    plugins: [cloudflare() as any],
    test: {
        include: ['test/**/*.test.ts'],
    },
})
