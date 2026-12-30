import { defineConfig } from 'drizzle-kit'

// The tables live in src/schema.ts; the SQL under migrations/ is generated from
// it, never written by hand.
export default defineConfig({
    dialect: 'sqlite',
    schema: './src/schema.ts',
    out: './migrations',
})
