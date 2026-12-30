# Target policy data

Target identities belong to policy, not the session or authentication logic.

`mailSingletonRates` preserves the existing rate of a one-target authenticated mail request for the named exact group or entity aliases. The normal writer still validates the requested group and resolves its targets; it receives only the rate, target groups, and deadline. Requests using other targets retain their supplied rate. An entity's catalog rate is not a replacement for an authenticated mail request's explicit rate.

The other tables preserve a private legacy receipt/provisioning profile. They do not expose a route or grant a device permission. A separate caller migration can remove compatibility data when older inputs are no longer supported.
