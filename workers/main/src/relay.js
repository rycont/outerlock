import {
    requireCurrentSessionParity,
    sessionMode,
    strictShadow,
} from '../d1-authority/current-shadow.mjs'
import { applyUnlock, unlockRate } from '../d1-authority/unlock.mjs'
import {
    disarmSocial,
    readSocialMode,
    setSocialModeFromMail,
} from './social-mode.js'
import {
    SOCIAL_MODE,
    readFeature,
    seedFeature,
    setFeatureFromMail,
    writeFeature,
} from '../d1-authority/feature-state.mjs'
import {
    readLockedProjection,
    readLockPolicySnapshot,
} from '../d1-authority/locked-projection.mjs'
import {
    mailSet,
    publishableDeadline,
    syncPolicyProjection,
    syncProjection,
} from '../d1-authority/compat.mjs'
import {
    accessValue,
    writeAccessState,
    readPolicy,
} from '../d1-authority/authority.mjs'
import { closeLock } from './lock-actions.js'
import { inspectCourseworkWindow } from './recovery-window.mjs'
import {
    observeFcmPolicy,
    readPushState,
    deliverFcmPolicy,
    makeFcmSender,
} from './fcm-policy.js'
import { passkeyApi, passkeyIdentity, passkeyOrigin } from './passkeys.js'
import { pruneUsage } from './access-usage.js'
import { mergeAlarm } from './alarm.js'
import { DurableObject } from 'cloudflare:workers'
import {
    getBlocklist,
    writeBlocklist,
    inventoryIds,
    nextdnsDomains,
    entriesFromTargets,
} from './blocklist.js'
import { triggerNextdnsSync } from './sync-trigger.js'
import {
    validateManifest,
    effectiveOpen,
    isFullOpen,
    blockedDomains,
} from './manifest.js'
import {
    readManifestState,
    writeManifestState,
    lockAuthority,
    lockAuthorityId,
} from './lock-state.js'

// Hint owner for this lock authority. KV stays the authority; the Relay only
// caches author-produced manifest hints so readers skip KV while a hint is fresh.
export const FCM_OUTBOX = 'outerlock-fcm-v1'
const authRelay = 'outerlock-auth-v1'
const LOCK_HINT_TTL_MS = 60_000
const validManifestHint = (value) =>
    !validateManifest(value).error && Number.isSafeInteger(value?.t)

async function manifestInventory(env) {
    const list = await getBlocklist(env)
    return { list, ids: inventoryIds(list) }
}

// The single state write path. The authoritative manifest commits first; the
// NextDNS layer is then asked to reconcile via the sync worker (its 1-minute
// cron is the backstop).
export async function completeManifestWrite(
    env,
    relay,
    manifest,
    options = {},
) {
    const result = await relay.commitManifestSerialized(manifest, {
        holdHint: options.holdHint === true,
    })
    try {
        options.record?.({
            at: Date.now(),
            open: result.manifest.open,
            rev: result.manifest.revision,
        })
    } catch {}
    if (!result.unchanged) {
        try {
            options.trigger?.()
        } catch {}
    }
    return result
}

async function writeManifestUnderBoundary(env, relay, manifest, options = {}) {
    const { list, ids } = await manifestInventory(env)
    const domains = nextdnsDomains(list)
    const blocked = blockedDomains(manifest, ids, domains)
    const stored = await writeManifestState(env, {
        ...manifest,
        enteredAt: manifest.enteredAt ?? Date.now(),
    })
    try {
        options.record?.({
            at: Date.now(),
            open: stored.open,
            rev: stored.revision,
        })
    } catch {}
    const result = { manifest: stored, nextdns: domains, blocked }
    let noted = false
    try {
        await relay.noteManifestHint({ ...stored, t: Date.now() })
        noted = true
    } catch (error) {
        console.error(
            'Manifest committed but read-through hint failed',
            stored.revision,
            error.message,
        )
    }
    // Skip the push when the note failed: after a same-revision conflict the
    // push would re-add the losing hint, and after a storage failure the DO
    // cannot persist it anyway. Awaiting also avoids a floating rejection
    // when relay is a remote stub.
    if (noted && !options.holdHint) {
        try {
            await relay.pushManifestHint(stored)
        } catch (error) {
            console.error('manifest hint push failed', error.message)
        }
    }
    // A manifest with an expiry relocks itself: wake this DO at expiresAt so the
    // alarm handler can commit the locked manifest (and settle the interval).
    let expiryScheduled = null
    if (stored.expiresAt !== null) {
        expiryScheduled = false
        try {
            await relay.scheduleManifestCheck(stored.expiresAt + 250)
            expiryScheduled = true
        } catch (error) {
            console.error('manifest expiry check not scheduled', error.message)
        }
    }
    // NextDNS layer reconciles out of band; the caller's trigger carries its
    // waitUntil so the trigger survives the response.
    try {
        options.trigger?.()
    } catch {}
    return { ...result, expiryScheduled }
}

export class Relay extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env)
        this.lockQueue = Promise.resolve()
        this.manifestWriterQueue = Promise.resolve()
        this.manifestHint = undefined
        this.hintConflictRevision = 0
        this.ctx.blockConcurrencyWhile(async () => {
            const [hint, conflictRev] = await Promise.all([
                this.ctx.storage.get('manifest:hint:v1'),
                this.ctx.storage.get('manifest:hint:conflict-rev'),
            ])
            // The conflict tombstone must survive restarts: a same-revision echo
            // after a cold start is refused exactly like the original conflict.
            this.hintConflictRevision =
                Number.isSafeInteger(conflictRev) && conflictRev > 0
                    ? conflictRev
                    : 0
            if (hint && validManifestHint(hint)) {
                // One cold-start cross-check: a KV manifest newer than the persisted
                // hint means a commit happened without a durable hint (hint-storage
                // failure or an old-version writer). Drop the stale hint instead of
                // reviving it over the newer committed state.
                try {
                    const stored = await readManifestState(this.env)
                    if (stored && stored.revision > hint.revision) {
                        try {
                            await this.ctx.storage.delete?.('manifest:hint:v1')
                        } catch {}
                        return
                    }
                } catch {}
            }
            this.manifestHint = hint
        })
    }
    // A promise queue serializes external NextDNS I/O as well as state commits.
    // Do not use blockConcurrencyWhile here: its 30s reset could interrupt a
    // legitimate multi-domain NextDNS update. Rejections must not poison the queue.
    lockTask(action) {
        const task = this.lockQueue.then(action)
        this.lockQueue = task.catch(() => {})
        return task
    }
    manifestWriterTask(action) {
        const pending = this.manifestWriterQueue.then(action)
        this.manifestWriterQueue = pending.catch(() => {})
        return pending
    }
    #isD1SessionWriter() {
        return this.ctx.id.toString() === lockAuthorityId(this.env).toString()
    }
    #d1SessionWriterTask(action) {
        if (!this.#isD1SessionWriter())
            throw new Error('D1 session write requires the phone Relay')
        return this.manifestWriterTask(async () => {
            const shadow = sessionMode(this.env)
            if (strictShadow(shadow))
                await requireCurrentSessionParity(this.env.AUTHORITY)
            return action(shadow)
        })
    }
    removeLockedHintWriter(writer) {
        const writers = this.lockedHintWriters
        writers?.delete(writer)
        if (!writers?.size && this.lockedHintTimer !== undefined) {
            clearInterval(this.lockedHintTimer)
            this.lockedHintTimer = undefined
            this.lockedHintProjection = undefined
        }
    }
    writeLockedHint(writer, text) {
        const count = this.lockedHintWriters?.get(writer)
        if (count === undefined) return
        if (count >= 4) {
            this.removeLockedHintWriter(writer)
            writer.abort('slow stream').catch(() => {})
            return
        }
        this.lockedHintWriters.set(writer, count + 1)
        writer.write(text).then(
            () => {
                const remaining = this.lockedHintWriters.get(writer)
                if (remaining !== undefined)
                    this.lockedHintWriters.set(writer, remaining - 1)
            },
            () => this.removeLockedHintWriter(writer),
        )
    }
    publicHint(text) {
        for (const writer of this.lockedHintWriters?.keys() ?? [])
            this.writeLockedHint(writer, text)
    }
    async subscribeLockedChanges() {
        const writers = (this.lockedHintWriters ??= new Map())
        if (!writers.size) {
            const snapshot = JSON.stringify(
                await readLockedProjection(
                    this.env.AUTHORITY,
                    Date.now(),
                    sessionMode(this.env),
                ),
            )
            if (!writers.size) this.lockedHintProjection = snapshot
        }
        if (writers.size >= 128)
            return new Response('temporarily full', {
                status: 503,
                headers: { 'retry-after': '30' },
            })
        const { readable, writable } = new TransformStream()
        const writer = writable.getWriter()
        writers.set(writer, 0)
        const drop = () => this.removeLockedHintWriter(writer)
        writer.closed.then(drop, drop)
        this.writeLockedHint(writer, 'event: changed\ndata: {}\n\n')
        if (this.lockedHintTimer === undefined)
            this.lockedHintTimer = setInterval(
                () => this.publicHint(': heartbeat\n\n'),
                30_000,
            )
        return new Response(readable.pipeThrough(new TextEncoderStream()), {
            headers: {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-store',
            },
        })
    }
    async publishD1() {
        const state = await syncPolicyProjection(
            this.env.AUTHORITY,
            Date.now(),
            sessionMode(this.env),
        )
        const domain = await publishableDeadline(
            this.env.AUTHORITY,
            Date.now(),
            sessionMode(this.env),
        )
        if (Number.isFinite(domain))
            await mergeAlarm(this.ctx.storage, domain + 100)
        try {
            if (this.lockedHintWriters?.size) {
                const next = JSON.stringify(
                    await readLockedProjection(
                        this.env.AUTHORITY,
                        Date.now(),
                        sessionMode(this.env),
                    ),
                )
                if (
                    this.lockedHintWriters.size &&
                    next !== this.lockedHintProjection
                ) {
                    this.lockedHintProjection = next
                    this.publicHint('event: changed\ndata: {}\n\n')
                }
            }
        } catch {
            console.error('public lock hint unavailable')
        }
        if (this.env.FCM_SERVICE_ACCOUNT) {
            const queue = this.env.RELAY.get(
                this.env.RELAY.idFromName(FCM_OUTBOX),
            )
            this.ctx.waitUntil(
                queue
                    .observeLockForFcm()
                    .catch(() => console.error('FCM observation unavailable')),
            )
        }
        const dnsProjection = JSON.stringify(state.open)
        if (this.doorbellOpen === dnsProjection) return
        this.doorbellOpen = dnsProjection
        triggerNextdnsSync(this.env, (promise) => this.ctx.waitUntil(promise))
    }
    async decayD1(day) {
        const db = this.env.AUTHORITY
        await db
            .prepare(`INSERT INTO ledger(id,at_ms,delta_seconds,kind,evidence,source_json)
         SELECT ?,?, -CAST(round(balance*0.1) AS INTEGER),'deduction',?,'{}' FROM
         (SELECT COALESCE(SUM(delta_seconds),0) AS balance FROM ledger) WHERE balance>0 AND round(balance*0.1)>0
         ON CONFLICT(id) DO NOTHING`)
            .bind('decay-' + day, Date.now(), 'Daily 00:00 KST decay')
            .run()
    }
    // The relay's stored record stays authoritative until the read switch. Every
    // read seeds the D1 row once and reports a divergence instead of hiding it,
    // so the switch only happens on a value both stores agree on.
    async readSocialMode() {
        return this.manifestWriterTask(async () => {
            const enabled = await readSocialMode(this.ctx.storage)
            if (!this.env.AUTHORITY) return enabled
            try {
                const stored = await this.ctx.storage.get('social-mode:v1')
                await seedFeature(this.env.AUTHORITY, SOCIAL_MODE, stored)
                const row = await readFeature(this.env.AUTHORITY, SOCIAL_MODE)
                if (row && row.enabled !== enabled)
                    console.error('social-mode divergence', {
                        stored: enabled,
                        d1: row.enabled,
                        updatedBy: row.updatedBy,
                    })
            } catch {
                console.error('social-mode seed unavailable')
            }
            return enabled
        })
    }
    async setSocialModeFromMail(cmd) {
        if (!this.env.AUTHORITY) return { result: 'unavailable' }
        return this.#d1SessionWriterTask(async () => {
            const result = await setSocialModeFromMail(this.ctx.storage, cmd)
            if (result.result === 'applied' || result.result === 'unchanged')
                try {
                    await setFeatureFromMail(
                        this.env.AUTHORITY,
                        SOCIAL_MODE,
                        cmd,
                    )
                } catch {
                    // The stored record already changed; D1 is repaired by the
                    // next seed or read rather than failing the mail command.
                    console.error('social-mode D1 mirror unavailable')
                }
            return result
        })
    }
    async applyOwnerLock(ifMatch) {
        if (!this.env.AUTHORITY) return { status: 503, error: 'unavailable' }
        return this.#d1SessionWriterTask(async (shadow) => {
            const result = await closeLock(
                this.env.AUTHORITY,
                ifMatch,
                Date.now(),
                shadow,
            )
            if (result.changed)
                try {
                    await this.publishD1()
                } catch {
                    console.error('D1 lock publish unavailable')
                }
            return result
        })
    }
    async readUnlockTerms() {
        if (!this.env.AUTHORITY) return { status: 503, error: 'unavailable' }
        return this.#d1SessionWriterTask(async () => {
            const social = await readSocialMode(this.ctx.storage)
            return { social, rate: unlockRate(social) }
        })
    }
    async applyOwnerUnlock(cmd) {
        if (!this.env.AUTHORITY) return { status: 503, error: 'unavailable' }
        return this.#d1SessionWriterTask(async (shadow) => {
            const result = await applyUnlock(this.env.AUTHORITY, cmd, {
                social: await readSocialMode(this.ctx.storage),
                shadow,
            })
            if (result.status === 200)
                try {
                    await this.publishD1()
                } catch {
                    console.error('D1 unlock publish unavailable')
                }
            return result
        })
    }
    // Owner switches a feature from the app. The relay storage record and the D1
    // row are written inside one serialized step, so the migration never has two
    // writers and the live value cannot diverge.
    async setOwnerFeature(cmd) {
        if (!this.env.AUTHORITY) return { status: 503, error: 'unavailable' }
        const { name, enabled } = cmd ?? {}
        if (name !== SOCIAL_MODE || typeof enabled !== 'boolean')
            return { status: 400, error: 'invalid_request' }
        return this.#d1SessionWriterTask(async (shadow) => {
            const now = Date.now()
            const source = {
                id: `session:${crypto.randomUUID()}`,
                receiveTime: now,
                armedAt: enabled ? now : null,
            }
            // 모드를 끄는 것은 그 모드가 연 세션을 닫는 일이기도 하다. 다른 방식으로
            // 열린 창(무료 면제, 긴급 해제)은 건드리지 않는다. 예전 /api/social-mode/off와
            // 같은 동작이며, 앱이 그 경로 대신 이 엔드포인트를 쓴다.
            if (!enabled) {
                const closed = await disarmSocial(
                    this.env.AUTHORITY,
                    this.ctx.storage,
                    { shadow, now },
                )
                // 'unavailable'은 닫을 세션이 없다는 뜻이므로 모드를 끄는 일은 계속한다.
                if (
                    !['applied', 'unchanged', 'unavailable'].includes(
                        closed.result,
                    )
                )
                    return { status: 503, error: 'unavailable' }
            }
            await this.ctx.storage.put('social-mode:v1', {
                enabled,
                receiveTime: now,
                id: source.id,
                armedAt: source.armedAt,
                ...(enabled ? {} : { disabledAt: now }),
            })
            await writeFeature(this.env.AUTHORITY, name, enabled, {
                updatedBy: 'session',
                source,
                now,
            })
            return { status: 200, name, enabled }
        })
    }
    async disableSocial() {
        if (!this.env.AUTHORITY) return { result: 'unavailable' }
        return this.#d1SessionWriterTask(async (shadow) => {
            const result = await disarmSocial(
                this.env.AUTHORITY,
                this.ctx.storage,
                { shadow },
            )
            if (result.result === 'applied') {
                try {
                    await writeFeature(this.env.AUTHORITY, SOCIAL_MODE, false, {
                        updatedBy: 'session',
                        source: {
                            id: `session:${crypto.randomUUID()}`,
                            receiveTime: Date.now(),
                            armedAt: null,
                        },
                    })
                } catch {
                    console.error('social-mode D1 mirror unavailable')
                }
                await this.publishD1()
            }
            return result
        })
    }
    async openFromMail(cmd) {
        if (this.env.AUTHORITY)
            return this.#d1SessionWriterTask(async (shadow) => {
                const result = await mailSet(
                    this.env.AUTHORITY,
                    cmd,
                    Date.now(),
                    shadow,
                    this.env.ACCESS_OPERATION_JOURNAL === '1',
                )
                if (
                    result.result === 'applied' ||
                    result.result === 'unchanged'
                )
                    await this.publishD1()
                return result
            })
        return { result: 'unavailable' }
    }
    async commitManifestSerialized(manifest, options = {}) {
        if (this.env.AUTHORITY)
            return this.#d1SessionWriterTask(async (shadow) => {
                if (manifest.open.length) {
                    if (
                        manifest.reason !== 'noon-release' ||
                        manifest.sessionId !== null
                    )
                        throw new Error(
                            'legacy manifest open unavailable on D1',
                        )
                    const manifest2 = await readPolicy(
                        this.env.AUTHORITY,
                        Date.now(),
                        shadow,
                    )
                    if (!manifest2)
                        throw new Error('authority is not initialized')
                    const now = Date.now()
                    const journal = this.env.ACCESS_OPERATION_JOURNAL === '1'
                    if (manifest2.open.length && !journal)
                        throw new Error(
                            'scheduled release conflicts with an active session',
                        )
                    const result = await writeAccessState(
                        this.env.AUTHORITY,
                        accessValue(0, 1, ['*'], manifest.expiresAt),
                        {
                            requireInactive: true,
                            operation: journal
                                ? {
                                      origin: 'noon',
                                      id: `noon:${manifest.expiresAt}`,
                                  }
                                : undefined,
                        },
                        now,
                        shadow,
                    )
                    if (!['applied', 'unchanged'].includes(result.result))
                        throw new Error('noon release failed')
                    if (result.result === 'unchanged')
                        return {
                            manifest: manifest2,
                            unchanged: true,
                            expiryScheduled: false,
                        }
                    await this.publishD1()
                    const stored = await syncProjection(
                        this.env.AUTHORITY,
                        Date.now(),
                        sessionMode(this.env),
                    )
                    const { list } = await manifestInventory(this.env)
                    return {
                        manifest: stored,
                        nextdns: nextdnsDomains(list),
                        blocked: [],
                        expiryScheduled: true,
                    }
                }
                const now = Date.now()
                const result2 = await writeAccessState(
                    this.env.AUTHORITY,
                    accessValue(1, 1, [], now),
                    {},
                    now,
                    shadow,
                )
                if (!['applied', 'unchanged'].includes(result2.result))
                    throw new Error('D1 lock failed')
                await this.publishD1()
                const stored = await syncProjection(
                    this.env.AUTHORITY,
                    Date.now(),
                    sessionMode(this.env),
                )
                const { list, ids } = await manifestInventory(this.env)
                const nextdns = nextdnsDomains(list)
                return {
                    manifest: stored,
                    nextdns,
                    blocked: blockedDomains(stored, ids, nextdns),
                    expiryScheduled: null,
                }
            })
        return this.manifestWriterTask(() =>
            writeManifestUnderBoundary(this.env, this, manifest, options),
        )
    }
    async readManifestHint(now = Date.now()) {
        const value = this.manifestHint
        if (value && !validManifestHint(value)) {
            // A corrupt hint is never served and must not fail reads: drop it
            // and let callers fall back to the KV authority.
            this.manifestHint = undefined
            try {
                await this.ctx.storage.delete?.('manifest:hint:v1')
            } catch {}
            return null
        }
        // A hint may be newer than the KV fallback; preserve writer
        // recency while TTL is fresh.
        if (!value || now - value.t > LOCK_HINT_TTL_MS) return null
        const { t, ...manifest } = value
        return manifest
    }
    async noteManifestHint(value) {
        if (!validManifestHint(value)) throw new Error('invalid manifest hint')
        return this.lockTask(async () => {
            const current = this.manifestHint
            // A revision at or below a recorded conflict is never re-added: a
            // contested revision resolves to KV last-wins, and a retry or push
            // echo must not resurrect the losing side. New writes always get a
            // revision above the KV pair, hence above any conflicted one.
            if (value.revision <= this.hintConflictRevision)
                return {
                    revision: current?.revision ?? value.revision,
                    updated: false,
                }
            if (current && value.revision < current.revision)
                return { revision: current.revision, updated: false }
            if (
                current &&
                value.revision === current.revision &&
                JSON.stringify(current.open) !== JSON.stringify(value.open)
            ) {
                // Same-revision conflict: never keep serving a contested hint.
                // Evict so readers fall back to the KV authority (last-wins),
                // matching direct KV reads.
                this.manifestHint = undefined
                this.hintConflictRevision = Math.max(
                    this.hintConflictRevision,
                    value.revision,
                )
                try {
                    await this.ctx.storage.delete?.('manifest:hint:v1')
                } catch {}
                try {
                    await this.ctx.storage.put(
                        'manifest:hint:conflict-rev',
                        this.hintConflictRevision,
                    )
                } catch {}
                throw new Error(
                    'conflicting manifest for revision ' + value.revision,
                )
            }
            const record = { ...value, t: Date.now() }
            try {
                await this.ctx.storage.put('manifest:hint:v1', record)
            } catch (error) {
                // The KV manifest already committed. Drop the in-memory hint so
                // readers fail open to the KV authority instead of serving a
                // hint we know is older than the committed write.
                this.manifestHint = undefined
                try {
                    await this.ctx.storage.delete?.('manifest:hint:v1')
                } catch {}
                throw error
            }
            this.manifestHint = record
            return {
                revision: value.revision,
                updated: !current || value.revision > current.revision,
            }
        })
    }
    async pushManifestHint(manifest) {
        if (validateManifest(manifest).error)
            throw new Error('invalid manifest hint')
        // Old-version callers push without noteManifestHint; adopting the pushed
        // state keeps mixed-version writers visible to hint readers. Conflicts
        // and storage failures only skip the adoption, never the broadcast.
        try {
            await this.noteManifestHint({ ...manifest, t: Date.now() })
        } catch (error) {
            console.error('pushed manifest hint not adopted', error.message)
        }
    }
    async scheduleManifestCheck(at) {
        if (!Number.isSafeInteger(at) || at < 0)
            throw new Error('invalid manifest check')
        await mergeAlarm(this.ctx.storage, at)
    }
    async updateLockTargets(nextdns, pluck) {
        return this.lockTask(async () => {
            const current = await getBlocklist(this.env)
            const target = entriesFromTargets(current.entries, nextdns, pluck)
            if (target.error) throw new Error(target.error)
            const list = await writeBlocklist(this.env, {
                ...current,
                entries: target.entries,
            })
            // The sync worker reconciles the NextDNS layer from the new list.
            triggerNextdnsSync(this.env, (promise) =>
                this.ctx.waitUntil(promise),
            )
            return { updated: list.updated }
        })
    }
    async coursework8244409() {
        if (this.env.AUTHORITY) {
            const result = await this.env.AUTHORITY.prepare(
                'SELECT 1 AS credited FROM ledger WHERE evidence LIKE ? OR source_json LIKE ? LIMIT 1',
            )
                .bind('%8244409%', '%8244409%')
                .first()
            return { result: result ? 'already_credited' : 'review_required' }
        }
        const result2 = await inspectCourseworkWindow(this.ctx.storage, {
            id: '8244409',
            tokens: ['RYC-175', '14주차 결과보고서'],
            lastKnownNotSubmittedAt: Date.parse('2026-12-13T15:30:00+09:00'),
        })
        return {
            result:
                result2.result === 'found'
                    ? 'already_credited'
                    : result2.result === 'no_post_submission_credit'
                      ? result2.result
                      : 'review_required',
        }
    }

    async decay(day) {
        if (this.env.AUTHORITY) return this.decayD1(day)
        return await this.ctx.storage.transaction(async (tx) => {
            const id = 'decay-' + day
            const prior = await tx.get('bank:id:' + id)
            if (prior) return { ok: true, replayed: true, entry: prior }
            const state = await tx.get('bank:state')
            if (!state || !(state.balance_seconds > 0))
                return { ok: true, skipped: true }
            const seconds = Math.round(state.balance_seconds * 0.1)
            if (seconds < 1) return { ok: true, skipped: true }
            const balance = state.balance_seconds - seconds
            const entry = {
                id,
                kind: 'deduction',
                seconds,
                delta_seconds: -seconds,
                reason:
                    'Daily 00:00 KST decay: 10% of the balance (' +
                    state.balance_seconds +
                    's) expires, rounded to whole seconds',
                balance_after_seconds: balance,
                seq: state.seq + 1,
                recorded_at: new Date().toISOString(),
            }
            await tx.put({
                'bank:state': { balance_seconds: balance, seq: entry.seq },
                ['bank:tx:' + String(entry.seq).padStart(12, '0')]: entry,
                ['bank:id:' + id]: entry,
            })
            return { ok: true, replayed: false, entry }
        })
    }
    isRelay(name) {
        return (
            this.ctx.id.toString() ===
            this.env.RELAY.idFromName(name).toString()
        )
    }
    async observeLockForFcm() {
        if (
            !this.isRelay(FCM_OUTBOX) ||
            !this.env.AUTHORITY ||
            !this.env.FCM_SERVICE_ACCOUNT
        )
            return
        // Serialize observations so an older read cannot replace a newer snapshot.
        await this.manifestWriterTask(async () => {
            const now = Date.now()
            const mode = sessionMode(this.env)
            const { locked, entities } = await readLockPolicySnapshot(
                this.env.AUTHORITY,
                now,
                mode,
            )
            await observeFcmPolicy(this.ctx.storage, {
                locked,
                list: JSON.stringify(entities),
            })
        })
    }
    // True for any live passkey session. There is one person here, so a session
    // is the whole authorization: no role decides what it may do.
    async hasSession(authorization, cookie) {
        if (!this.isRelay(authRelay)) throw new Error('wrong auth store')
        const origin = passkeyOrigin(this.env)?.origin
        if (!origin) return false
        const headers = new Headers()
        if (authorization) headers.set('Authorization', authorization)
        if (cookie) headers.set('Cookie', cookie)
        return !!(await passkeyIdentity(
            new Request(origin, { headers }),
            this.ctx.storage,
        ))
    }
    // One-time, irreversible removal of what earlier versions stored about
    // devices: registrations, refresh proofs, push tokens and access sessions.
    async purgeDeviceStorage() {
        if (this.env.DEVICE_STORAGE_PURGE !== '1') return { disabled: true }
        let deleted = 0
        for (const prefix of ['device-jwt:v1:', 'access:']) {
            for (;;) {
                const rows = await this.ctx.storage.list({ prefix, limit: 128 })
                if (!rows.size) break
                await this.ctx.storage.delete([...rows.keys()])
                deleted += rows.size
            }
        }
        return { deleted }
    }
    async fetch(request) {
        const url = new URL(request.url)
        if (
            url.origin === 'https://outerlock.internal' &&
            url.pathname === '/locked/changes' &&
            request.method === 'GET'
        )
            return this.subscribeLockedChanges()
        // Read-only view of the push path, for the probe: what the last
        // observation saw and what the last send attempt returned. No secrets.
        if (
            url.origin === 'https://outerlock.internal' &&
            url.pathname === '/push/state' &&
            request.method === 'GET' &&
            this.isRelay(FCM_OUTBOX)
        )
            return Response.json(await readPushState(this.ctx.storage))
        if (url.pathname.startsWith('/auth/passkeys/'))
            return passkeyApi(request, this.env, this.ctx.storage)
        return new Response('not found', { status: 404 })
    }
    async alarm() {
        if (this.isRelay(FCM_OUTBOX)) {
            if (!this.env.FCM_SERVICE_ACCOUNT) return
            await deliverFcmPolicy(this.ctx.storage, {
                sender: () => makeFcmSender(this.env),
            })
            return
        }
        try {
            // an expired manifest relocks itself; settlement rides the same write
            await this.manifestWriterTask(async () => {
                if (this.env.AUTHORITY) {
                    if (this.#isD1SessionWriter()) await this.publishD1()
                    return
                }
                const stored = await readManifestState(this.env)
                if (
                    stored &&
                    stored.expiresAt !== null &&
                    Date.now() >= stored.expiresAt
                ) {
                    await writeManifestUnderBoundary(
                        this.env,
                        this,
                        {
                            open: [],
                            reason: 'locked',
                            sessionId: null,
                            expiresAt: null,
                            enteredAt: Date.now(),
                        },
                        {
                            trigger: () =>
                                triggerNextdnsSync(this.env, (promise) =>
                                    this.ctx.waitUntil(promise),
                                ),
                        },
                    )
                } else if (stored && stored.expiresAt !== null) {
                    await mergeAlarm(this.ctx.storage, stored.expiresAt + 250)
                }
            })
        } catch (error) {
            console.error('manifest expiry relock failed', error.message)
            await mergeAlarm(this.ctx.storage, Date.now() + 30000).catch(
                () => {},
            )
        }
        // An expired session is a lock-state change like any other, so the same
        // observation the write path runs has to run here too. Without it the
        // phone only learns about the relock the next time something reads.
        if (this.env.FCM_SERVICE_ACCOUNT) {
            const queue = this.env.RELAY.get(
                this.env.RELAY.idFromName(FCM_OUTBOX),
            )
            this.ctx.waitUntil(
                queue
                    .observeLockForFcm()
                    .catch(() => console.error('FCM observation unavailable')),
            )
        }
        try {
            // usage retention cleanup runs independent of uploads
            const pending = await pruneUsage(this.ctx.storage, Date.now())
            if (pending.next !== null)
                await mergeAlarm(
                    this.ctx.storage,
                    Math.max(pending.next, Date.now() + 1000),
                )
        } catch {
            await mergeAlarm(this.ctx.storage, Date.now() + 60000)
        }
    }
}
