import { describe, expect, it } from 'vitest'
import { runInNewContext } from 'node:vm'
import { appPage } from '../src/passkeys.ts'

/** The module script the desktop page ships, without its <script> wrapper. */
const script = (page = appPage()) => {
    const match = page.match(/<script type="module">([\s\S]*?)<\/script>/)
    if (!match) throw new Error('the page carries a module script')
    return match[1]
}

const base64url = (value: string) => Buffer.from(value).toString('base64url')

type Seen = { publicKey?: any; native?: boolean }

const run = async (hash: string, credential: unknown, seen: Seen = {}, page = appPage()) => {
    const status = { textContent: '' }
    const button: { disabled?: boolean; onclick?: () => Promise<void> } = {}
    const redirects: string[] = []
    const context: Record<string, unknown> = {
        document: { querySelector: (name: string) => (name === '#go' ? button : status) },
        location: { hash, replace: (url: string) => redirects.push(url) },
        navigator: {
            credentials: {
                get: Object.assign(
                    async (options: { publicKey: unknown }) => {
                        seen.publicKey = options.publicKey
                        return credential
                    },
                    // A page with no passkey provider sees the browser's native
                    // function; the harness reports whichever it is given.
                    seen.native ? { toString: () => 'function get() { [native code] }' } : {},
                ),
            },
        },
        TextDecoder,
        TextEncoder,
        URLSearchParams,
        atob,
        btoa,
        console,
    }
    await runInNewContext(`(async () => { ${script(page)} })()`, context)
    return { status, button, redirects, seen, click: async () => button.onclick?.() }
}

const assertionCredential = () => ({
    id: 'cred-1',
    rawId: new Uint8Array([1, 2, 3]).buffer,
    type: 'public-key',
    response: {
        clientDataJSON: new Uint8Array([4, 5]).buffer,
        authenticatorData: new Uint8Array([6]).buffer,
        signature: new Uint8Array([7, 8]).buffer,
        userHandle: null,
    },
})

const request = (flow: string, options: Record<string, unknown>) =>
    `#request=${base64url(JSON.stringify({ flow_id: flow, public_key: options }))}`

const options = () => ({
    rpId: 'outerlock.rycont.workers.dev',
    challenge: Buffer.from('challenge-bytes').toString('base64url'),
    allowCredentials: [{ id: Buffer.from([9, 9]).toString('base64url'), type: 'public-key' }],
    timeout: 60000,
    userVerification: 'required',
})

describe('the desktop login page', () => {
    it('says whether a passkey provider took the page', async () => {
        const withoutProvider: Seen = { native: true }
        const quiet = await run(request('D'.repeat(24), options()), assertionCredential(), withoutProvider)
        expect(quiet.status.textContent).toContain('감지 안 됨')

        const withProvider: Seen = {}
        const loud = await run(request('D'.repeat(24), options()), assertionCredential(), withProvider)
        expect(loud.status.textContent).toContain('감지됨')
    })

    it('waits for the button before asking for a passkey', async () => {
        const seen: Seen = {}
        const page = await run(request('E'.repeat(24), options()), assertionCredential(), seen)
        expect(seen.publicKey).toBeUndefined()
        expect(page.redirects).toHaveLength(0)
        await page.click()
        expect(seen.publicKey).toBeTruthy()
        expect(page.redirects).toHaveLength(1)
    })

    it('hands the assertion back through the app scheme', async () => {
        const flow = 'F'.repeat(24)
        const page = await run(request(flow, options()), assertionCredential())
        await page.click()
        const { redirects } = page
        expect(redirects).toHaveLength(1)
        const prefix = 'outerlock://auth#response='
        expect(redirects[0].startsWith(prefix)).toBe(true)
        const answer = JSON.parse(
            Buffer.from(redirects[0].slice(prefix.length), 'base64url').toString('utf8'),
        )
        expect(answer.flow_id).toBe(flow)
        expect(answer.assertion.id).toBe('cred-1')
        expect(answer.assertion.type).toBe('public-key')
        expect(answer.assertion.rawId).toBe('AQID')
        expect(answer.assertion.response.signature).toBe('Bwg')
        expect(answer.assertion.response.userHandle).toBeNull()
    })

    it('decodes the challenge and credential ids before asking for the passkey', async () => {
        const seen: Seen = {}
        const page = await run(request('G'.repeat(24), options()), assertionCredential(), seen)
        await page.click()
        // The page runs in its own realm, so the bytes are what can be compared.
        expect(Buffer.from(seen.publicKey.challenge).toString('utf8')).toBe('challenge-bytes')
        expect(Object.prototype.toString.call(seen.publicKey.challenge)).toBe('[object Uint8Array]')
        expect([...seen.publicKey.allowCredentials[0].id]).toEqual([9, 9])
        expect(seen.publicKey.rpId).toBe('outerlock.rycont.workers.dev')
    })

    it('says what is missing instead of redirecting without a request', async () => {
        const page = await run('', assertionCredential())
        await page.click()
        expect(page.redirects).toHaveLength(0)
        expect(page.status.textContent).toContain('요청이 없습니다')
    })

    it('refuses a flow id the app would reject', async () => {
        const page = await run(request('short', options()), assertionCredential())
        await page.click()
        expect(page.redirects).toHaveLength(0)
        expect(page.status.textContent).toContain('흐름 번호')
    })

    it('hands the answer to the extension page instead of the app scheme', async () => {
        const callback = '/auth/passkeys/extension#response='
        const page = await run(request('F'.repeat(24), options()), assertionCredential(), {}, appPage(callback))
        await page.click()
        expect(page.redirects).toHaveLength(1)
        expect(page.redirects[0].startsWith(callback)).toBe(true)
        const answer = JSON.parse(
            Buffer.from(page.redirects[0].slice(callback.length), 'base64url').toString('utf8'),
        )
        expect(answer.flow_id).toBe('F'.repeat(24))
        expect(answer.assertion.id).toBe('cred-1')
    })

    it('reports a cancelled passkey instead of redirecting', async () => {
        const page = await run(request('H'.repeat(24), options()), null)
        await page.click()
        expect(page.redirects).toHaveLength(0)
        expect(page.status.textContent).toContain('패스키를 받지 못했습니다')
    })
})
