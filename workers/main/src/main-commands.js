// These ingress values are fixed by the Worker adapters, never read from a
// client payload. HTTP/device and mail authorization still happen at ingress.
// Do not translate a mail command into the owner's app access grant or vice
// versa. Existing authority methods retain receipt and accounting semantics.
export function runMainCommand(ports, ingress, kind, payload) {
    switch (ingress) {
        case 'session':
            switch (kind) {
                case 'unlock':
                    return ports.authority().applyOwnerUnlock(payload)
                case 'lock':
                    return ports.authority().applyOwnerLock(payload)
                case 'unlock-terms':
                    return ports.authority().readUnlockTerms()
                case 'social-disable':
                    return ports.authority().disableSocial()
                case 'feature':
                    return ports.authority().setOwnerFeature(payload)
            }
            break
        case 'mail':
            switch (kind) {
                case 'access':
                    return ports.authority().openFromMail(payload)
                case 'social-mode':
                    return ports.authority().setSocialModeFromMail(payload)
                case 'credit':
                    return ports.mailCredit(payload)
                case 'coursework':
                    return ports.mailCoursework()
                case 'lock':
                    return ports.mailLock()
            }
            break
        case 'public-read':
            if (kind === 'social-enabled')
                return ports.authority().readSocialMode()
            break
    }
    throw new TypeError('unsupported command for ingress')
}
