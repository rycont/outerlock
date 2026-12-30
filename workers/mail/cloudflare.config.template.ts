import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "outerlock-mail",
		compatibilityDate: "2026-01-01",
		entrypoint: "src/index.js",
		env: {
			ALLOWED_FROM: bindings.text("<SET_AT_DEPLOY>"),
			MAIL_COMMAND_TO: bindings.text("<SET_AT_DEPLOY>"),
			MAIL_REPLY_FROM: bindings.text("<SET_AT_DEPLOY>"),
			INBOX: bindings.kv({
				id: "<SET_AT_DEPLOY>",
			}),
			EMAIL: bindings.sendEmail({}),
			MAIL_LOCK: bindings.worker({
				worker: "outerlock",
				exportName: "MailLockEntrypoint",
			}),
		},
	},
});
