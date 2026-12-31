-- OAuth 2.1 for /mcp: registered clients, one-use codes, bearer tokens.
CREATE TABLE `oauth_clients` (
    `id` text PRIMARY KEY NOT NULL,
    `name` text NOT NULL,
    `redirect_uris` text NOT NULL,
    `created_at` integer NOT NULL
);
CREATE TABLE `oauth_codes` (
    `hash` text PRIMARY KEY NOT NULL,
    `client_id` text NOT NULL,
    `redirect_uri` text NOT NULL,
    `challenge` text NOT NULL,
    `scope` text NOT NULL,
    `expires_at` integer NOT NULL
);
CREATE TABLE `oauth_tokens` (
    `hash` text PRIMARY KEY NOT NULL,
    `client_id` text NOT NULL,
    `kind` text NOT NULL,
    `scope` text NOT NULL,
    `expires_at` integer NOT NULL
);
