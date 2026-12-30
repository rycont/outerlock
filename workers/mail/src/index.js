import { courseworkStatus } from './receipt.mjs'
import { EmailMessage } from 'cloudflare:email'

const STATE_URL = 'https://outerlock.rycont.workers.dev/locked'
const LOCK_URL = 'https://outerlock.rycont.workers.dev/lock'

function qpToText(encoded) {
    const clean = encoded.replace(/=\r?\n/g, '')
    const bytes = []
    for (let index = 0; index < clean.length; index++) {
        if (
            clean[index] === '=' &&
            index + 2 < clean.length &&
            /^[0-9A-Fa-f]{2}$/.test(clean.substr(index + 1, 2))
        ) {
            bytes.push(parseInt(clean.substr(index + 1, 2), 16))
            index += 2
        } else bytes.push(clean.charCodeAt(index) & 0xff)
    }
    return new TextDecoder('utf-8').decode(new Uint8Array(bytes))
}

function firstAuthResults(rawBytes) {
    const head = new TextDecoder().decode(rawBytes.slice(0, 65536))
    const end = head.indexOf('\r\n\r\n')
    const block = end >= 0 ? head.slice(0, end) : head
    const fields = []
    for (const ln of block.split('\r\n')) {
        if (/^[ \t]/.test(ln) && fields.length)
            fields[fields.length - 1] += ' ' + ln.trim()
        else fields.push(ln)
    }
    for (const field of fields) {
        if (/^authentication-results:/i.test(field))
            return field.slice(field.indexOf(':') + 1).trim()
    }
    return null
}

function parseCommand(rawBytes) {
    const str = new TextDecoder('utf-8').decode(rawBytes)
    const sep = str.indexOf('\r\n\r\n')
    if (sep < 0) return null
    const head = str.slice(0, sep)
    let body = str.slice(sep + 4)
    // A signed-header list can contain this field name inside DKIM-Signature.
    // Unfold first, then read only the actual top-level MIME header.
    const cteFields = head
        .replace(/\r\n[ \t]+/g, ' ')
        .split('\r\n')
        .filter((line) => /^content-transfer-encoding:/i.test(line))
    if (cteFields.length > 1) return null
    const cte = cteFields[0]
        ?.slice(cteFields[0].indexOf(':') + 1)
        .trim()
        .toLowerCase()
    if (cte === 'base64') {
        try {
            body = new TextDecoder('utf-8').decode(
                Uint8Array.from(
                    atob(body.replace(/[^A-Za-z0-9+/=]/g, '')),
                    (character) => character.charCodeAt(0),
                ),
            )
        } catch (error) {
            return null
        }
    } else if (cte === 'quoted-printable') {
        body = qpToText(body)
    }
    let payload
    try {
        payload = JSON.parse(body.trim())
    } catch (error) {
        return null
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
        return null
    const keys = Object.keys(payload)

    if (payload.command === 'social-mode')
        return keys.length === 2 && typeof payload.enabled === 'boolean'
            ? payload
            : null
    if (payload.command === 'credit') {
        if (
            keys.length !== 4 ||
            !keys.every((key) =>
                ['command', 'operationId', 'seconds', 'reason'].includes(key),
            ) ||
            typeof payload.operationId !== 'string' ||
            !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(payload.operationId) ||
            !Number.isSafeInteger(payload.seconds) ||
            payload.seconds <= 0 ||
            typeof payload.reason !== 'string' ||
            payload.reason.length > 500 ||
            !payload.reason.trim() ||
            /[\x00-\x1f\x7f]/.test(payload.reason)
        )
            return null
        return payload
    }
    if (payload.command === 'unlock') {
        if (
            !keys.every((key) =>
                [
                    'command',
                    'until',
                    'expectedRevision',
                    'groups',
                    'rate',
                ].includes(key),
            ) ||
            !Number.isSafeInteger(payload.until) ||
            payload.until < 0 ||
            ('expectedRevision' in payload &&
                (!Number.isSafeInteger(payload.expectedRevision) ||
                    payload.expectedRevision < 0))
        )
            return null
        const groups = 'groups' in payload ? payload.groups : ['*']
        if (
            !Array.isArray(groups) ||
            !groups.length ||
            groups.some(
                (group) =>
                    typeof group !== 'string' ||
                    !/^(?:\*|[A-Za-z0-9:._-]{1,100})$/.test(group),
            )
        )
            return null
        const rate = 'rate' in payload ? payload.rate : 1
        if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0)
            return null
        let den = 1_000_000,
            num = Math.round(rate * den)
        if (!Number.isSafeInteger(num) || num / den !== rate) return null
        let left = num,
            right = den
        while (right) [left, right] = [right, left % right]
        num /= left
        den /= left
        if (num > 1_000_000 || den > 1_000_000) return null
        return { ...payload, groups, rateNum: num, rateDen: den }
    }
    // The current mail write accepts one state value. ``command`` only selects
    // the operation type; start, extension, partial scope and early end share it.
    if (payload.command === 'set-access' && 'state' in payload) {
        const st = payload.state
        if (
            !keys.every((key) =>
                ['command', 'state', 'ifCurrent'].includes(key),
            ) ||
            ('ifCurrent' in payload &&
                (typeof payload.ifCurrent !== 'string' ||
                    payload.ifCurrent.length < 1 ||
                    payload.ifCurrent.length > 512)) ||
            !st ||
            typeof st !== 'object' ||
            Array.isArray(st) ||
            Object.keys(st).sort().join() !== 'groups,rate,relockAt'
        )
            return null
        const { groups, rate, relockAt } = st
        if (
            !Number.isSafeInteger(relockAt) ||
            relockAt < 0 ||
            !Array.isArray(groups) ||
            groups.length > 256 ||
            groups.some(
                (item) =>
                    typeof item !== 'string' ||
                    !/^(?:\*|[A-Za-z0-9:._-]{1,100})$/.test(item),
            ) ||
            !rate ||
            typeof rate !== 'object' ||
            Array.isArray(rate) ||
            Object.keys(rate).sort().join() !== 'denominator,numerator' ||
            !Number.isSafeInteger(rate.numerator) ||
            rate.numerator < 0 ||
            rate.numerator > 1_000_000 ||
            !Number.isSafeInteger(rate.denominator) ||
            rate.denominator < 1 ||
            rate.denominator > 1_000_000
        )
            return null
        return {
            command: 'set-access',
            ...('ifCurrent' in payload ? { ifCurrent: payload.ifCurrent } : {}),
            until: relockAt,
            groups,
            rateNum: rate.numerator,
            rateDen: rate.denominator,
        }
    }
    // Temporary compatibility for previously delivered flat values and commands.
    if (
        payload.command === 'set-access' &&
        Number.isSafeInteger(payload.until) &&
        Array.isArray(payload.groups) &&
        keys.every((key) =>
            ['command', 'until', 'groups', 'rateNum', 'rateDen'].includes(key),
        )
    )
        return payload
    if (keys.length !== 1 || keys[0] !== 'command') return null
    if (
        payload.command === 'status' ||
        payload.command === 'access-precondition' ||
        payload.command === 'lock' ||
        payload.command === 'coursework-8244409-status'
    )
        return payload.command
    return null
}

function routeMailbox(value) {
    if (typeof value !== 'string') return null
    const mailbox = value.trim()
    return /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(mailbox)
        ? mailbox
        : null
}

function replyRaw(from, to, subject, inReplyTo, text) {
    const right = new TextEncoder().encode(text)
    let bin = ''
    for (let index = 0; index < right.length; index++)
        bin += String.fromCharCode(right[index])
    const enc = btoa(bin)
    const subjB = btoa(unescape(encodeURIComponent(subject)))
    const lines = [
        'From: ' + from,
        'To: ' + to,
        'Subject: =?UTF-8?B?' + subjB + '?=',
        inReplyTo ? 'In-Reply-To: ' + inReplyTo : null,
        inReplyTo ? 'References: ' + inReplyTo : null,
        'Date: ' + new Date().toUTCString(),
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset="utf-8"',
        'Content-Transfer-Encoding: base64',
        '',
        enc,
    ].filter((item) => item != null)
    return lines.join('\r\n')
}

export default {
    async email(message, env, ctx) {
        try {
            const commandTo = routeMailbox(env.MAIL_COMMAND_TO)
            const replyFrom = routeMailbox(env.MAIL_REPLY_FROM)
            if (!commandTo || !replyFrom) return
            const raw = new Uint8Array(
                await new Response(message.raw).arrayBuffer(),
            )
            const ar = firstAuthResults(raw)
            if (!ar) return
            if (ar.split(';')[0].trim().toLowerCase() !== 'mx.cloudflare.net')
                return
            if (!/dmarc=pass/i.test(ar)) return
            const from = message.headers.get('from') || ''
            const match = from
                .toLowerCase()
                .match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/)
            if (
                !match ||
                !env.ALLOWED_FROM ||
                match[0] !== env.ALLOWED_FROM.toLowerCase()
            )
                return
            const dateH = message.headers.get('date')
            const target = dateH ? Date.parse(dateH) : NaN
            const now = Date.now()
            if (
                !isFinite(target) ||
                now - target > 10 * 60 * 1000 ||
                target - now > 5 * 60 * 1000
            )
                return
            const mid = (message.headers.get('message-id') || '').trim()
            const subjectRaw = message.headers.get('subject') || ''
            const parsed = parseCommand(raw)
            const cmd =
                typeof parsed === 'object' && parsed !== null
                    ? parsed.command
                    : parsed
            const writes = [
                'unlock',
                'lock',
                'set-access',
                'credit',
                'social-mode',
            ].includes(cmd)
            const guardedRead = cmd === 'access-precondition'
            if (cmd === 'coursework-8244409-status' || writes || guardedRead) {
                const mailbox = env.ALLOWED_FROM.toLowerCase()
                const domain = mailbox.split('@')[1]
                const header =
                    /(?:^|;)\s*dmarc=pass\b([^;]*)/i.exec(ar)?.[1] ?? ''
                const aligned = /(?:^|\s)header\.from=([a-z0-9.-]+)(?=\s|$)/i
                    .exec(header)?.[1]
                    ?.toLowerCase()
                const replyTo = (message.headers.get('reply-to') ?? '')
                    .trim()
                    .toLowerCase()
                if (
                    aligned !== domain ||
                    (replyTo &&
                        replyTo !== mailbox &&
                        replyTo !== `<${mailbox}>`)
                )
                    return
                if (message.to?.toLowerCase() !== commandTo.toLowerCase())
                    return
                if (writes || guardedRead) {
                    const header = new TextDecoder()
                        .decode(raw)
                        .split('\r\n\r\n', 1)[0]
                    if (
                        (header.match(/^From:/gim) ?? []).length !== 1 ||
                        !mid ||
                        now - target > 300000 ||
                        target - now > 60000
                    )
                        return
                    const sender = from.trim().toLowerCase()
                    const single =
                        /^(?:[^@<>,;:]+\s*)?<([a-z0-9._%+-]+@[a-z0-9.-]+)>$/.exec(
                            sender,
                        )?.[1]
                    if (sender !== mailbox && single !== mailbox) return
                }
            }

            const id = now.toString(36) + '-' + crypto.randomUUID()
            if (!writes && !guardedRead)
                ctx.waitUntil(
                    env.INBOX.put('msg/' + id, raw, {
                        metadata: {
                            from,
                            to: message.to || '',
                            subject: subjectRaw,
                            ts: now,
                            bytes: raw.byteLength,
                            cmd: cmd || 'invalid',
                        },
                        expirationTtl: 604800,
                    }).catch(() => {}),
                )
            let body
            if (cmd === 'status') {
                body = await (await fetch(STATE_URL)).text()
            } else if (guardedRead) {
                body = JSON.stringify(await env.MAIL_LOCK.accessPrecondition())
            } else if (cmd === 'coursework-8244409-status') {
                body = JSON.stringify(await courseworkStatus(env.MAIL_LOCK))
            } else if (cmd === 'credit') {
                body = JSON.stringify(
                    await env.MAIL_LOCK.creditFromMail({
                        operationId: parsed.operationId,
                        seconds: parsed.seconds,
                        reason: parsed.reason,
                        receiveTime: target,
                    }),
                )
            } else if (cmd === 'social-mode') {
                const digest = await crypto.subtle.digest(
                    'SHA-256',
                    new TextEncoder().encode(mid),
                )
                const hash = Array.from(new Uint8Array(digest), (item) =>
                    item.toString(16).padStart(2, '0'),
                ).join('')
                body = JSON.stringify(
                    await env.MAIL_LOCK.setSocialModeFromMail({
                        enabled: parsed.enabled,
                        id: hash,
                        receiveTime: target,
                    }),
                )
            } else if (
                cmd === 'unlock' ||
                cmd === 'set-access' ||
                cmd === 'lock'
            ) {
                const identity = new TextEncoder().encode(mid)
                const hash = Array.from(
                    new Uint8Array(
                        await crypto.subtle.digest('SHA-256', identity),
                    ),
                    (item) => item.toString(16).padStart(2, '0'),
                ).join('')
                const oldLock = cmd === 'lock'
                // Translate the old mailbox vocabulary at the adapter only. All state
                // changes (including early end) use the same shape and operation ID.
                const value = oldLock
                    ? { until: 0, groups: [], rateNum: 1, rateDen: 1 }
                    : parsed
                const result = await env.MAIL_LOCK.openFromMail({
                    id: hash,
                    receiveTime: Math.min(target, now),
                    until: value.until,
                    expectedRevision: value.expectedRevision,
                    ...(value.ifCurrent === undefined
                        ? {}
                        : { ifCurrent: value.ifCurrent }),
                    rate: 1,
                    groups: value.groups,
                    rateNum: value.rateNum,
                    rateDen: value.rateDen,
                    absoluteUpdate:
                        value.ifCurrent === undefined &&
                        (oldLock ||
                            cmd === 'set-access' ||
                            value.expectedRevision === undefined),
                    explicitLock:
                        oldLock ||
                        (cmd === 'set-access' && value.groups.length === 0),
                })
                if (!oldLock) body = JSON.stringify(result)
                else {
                    const state = await (await fetch(LOCK_URL)).json()
                    body = JSON.stringify(
                        state.locked === true
                            ? result.result === 'applied'
                                ? { result: 'locked', changed: true, state }
                                : {
                                      result: 'already_locked',
                                      changed: false,
                                      state,
                                  }
                            : {
                                  result: 'still_unlocked',
                                  changed: false,
                                  state,
                              },
                    )
                }
            } else {
                body = JSON.stringify({
                    error: '알 수 없는 명령',
                    usage: [
                        { command: 'status' },
                        {
                            command: 'set-access',
                            state: {
                                rate: { numerator: 1, denominator: 1 },
                                groups: [],
                                relockAt: 0,
                            },
                        },
                    ],
                })
            }
            const raw2 = replyRaw(
                replyFrom,
                match[0],
                'outerlock: ' + (cmd || 'invalid'),
                mid,
                body,
            )
            await env.EMAIL.send(
                new EmailMessage(replyFrom, match[0], new Response(raw2).body),
            )
        } catch (error) {
            try {
                await env.INBOX.put(
                    'err/' + Date.now().toString(36),
                    String((error && (error.stack || error.message)) || error),
                    { expirationTtl: 86400 },
                )
            } catch (e2) {}
        }
    },
    async fetch() {
        return new Response('not found', { status: 404 })
    },
}
