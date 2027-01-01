-- A password manager only offers a stored passkey when the request names a
-- transport it can serve, so what the authenticator reported at registration is
-- kept. Rows from before this column fall back to internal+hybrid when read.
ALTER TABLE `passkey_credentials` ADD `transports` text;
