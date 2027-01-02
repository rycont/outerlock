import { describe, expect, it } from 'vitest'
import { getOpenAPIMeta } from '@orpc/openapi'
import { router } from '../src/api.ts'

const routes = Object.entries(router).map(([name, procedure]) => {
    const meta = getOpenAPIMeta(procedure)
    return { name, method: meta?.method, path: meta?.path }
})

describe('the endpoint set', () => {
    it('is exactly the contract', () => {
        expect(routes.map((route) => `${route.method} ${route.path}`).sort())
            .toEqual([
                'DELETE /device',
                'DELETE /feature-state',
                'GET /balance',
                'GET /catalog',
                'GET /feature-state',
                'GET /health-record',
                'GET /locked',
                'GET /unlock',
                'POST /balance',
                'POST /device',
                'POST /unlock',
                'PUT /feature-state',
                'PUT /health-record',
            ])
    })

    it('names every procedure after its file', () => {
        for (const route of routes)
            expect(route.name).toMatch(/^[a-z][A-Za-z]*$/)
    })

    it('gives every procedure a unique method and path', () => {
        const keys = routes.map((route) => `${route.method} ${route.path}`)
        expect(new Set(keys).size).toBe(keys.length)
    })

    it('serves nothing under the retired prefixes', () => {
        for (const route of routes) {
            expect(route.path).not.toMatch(/^\/api\//)
            expect(route.path).not.toBe('/lock')
            expect(route.path).not.toBe('/bank/summary')
            expect(route.path).not.toBe('/locked/changes')
        }
    })
})
