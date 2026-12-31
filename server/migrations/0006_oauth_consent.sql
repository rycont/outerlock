-- The approval form carries one use-only token instead of the request fields,
-- so the browser flow needs no Origin header to be trusted.
CREATE TABLE `oauth_consents` (
    `hash` text PRIMARY KEY NOT NULL,
    `client_id` text NOT NULL,
    `redirect_uri` text NOT NULL,
    `challenge` text NOT NULL,
    `scope` text NOT NULL,
    `state` text NOT NULL,
    `expires_at` integer NOT NULL
);
