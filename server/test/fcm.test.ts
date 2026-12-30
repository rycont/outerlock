import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { isRefusal } from '../src/fcm.ts'

describe('the FCM request', () => {
    it('asks the runtime not to follow redirects', () => {
        // redirect: 'error' is rejected by the Workers runtime before any request
        // is made, so this is the only place the mistake can be caught.
        const source = readFileSync(new URL('../src/fcm.ts', import.meta.url), 'utf8')
        expect(source).toContain("redirect: 'manual'")
        expect(source).not.toContain("redirect: 'error'")
    })

    it('treats any redirect as a refusal', () => {
        expect(isRefusal(301)).toBe(true)
        expect(isRefusal(302)).toBe(true)
        expect(isRefusal(307)).toBe(true)
        expect(isRefusal(200)).toBe(false)
        expect(isRefusal(400)).toBe(false)
        expect(isRefusal(503)).toBe(false)
    })
})
