/* The libsecret password API selects its encrypted, portal-backed store in
 * Flatpak. Do not talk directly to the host Secret Service or write tokens
 * to an unencrypted file. The JVM passes the token only over stdin/stdout. */
#define _DEFAULT_SOURCE
#include <libsecret/secret.h>
#include <stdio.h>
#include <string.h>

static const SecretSchema schema = {
    .name = "dev.rycont.Outerlock.OwnerLogin",
    .flags = SECRET_SCHEMA_DONT_MATCH_NAME,
    .attributes = {
        { "application", SECRET_SCHEMA_ATTRIBUTE_STRING },
        { "account", SECRET_SCHEMA_ATTRIBUTE_STRING },
        { NULL, 0 }
    }
};
#define OWNER_ATTRIBUTES "application", "outerlock", "account", "owner-desktop-login", NULL

enum { OK = 0, NOT_FOUND = 1, WALLET_ERROR = 2 };

int main(int argc, char **argv) {
    if (argc != 2) return WALLET_ERROR;
    GError *error = NULL;
    int result = WALLET_ERROR;
    if (strcmp(argv[1], "lookup") == 0) {
        char *value = secret_password_lookup_sync(&schema, NULL, &error, OWNER_ATTRIBUTES);
        if (value != NULL) {
            if (fputs(value, stdout) >= 0 && fflush(stdout) == 0) result = OK;
            secret_password_free(value);
        } else if (error == NULL) result = NOT_FOUND;
    } else if (strcmp(argv[1], "clear") == 0) {
        const gboolean removed = secret_password_clear_sync(&schema, NULL, &error, OWNER_ATTRIBUTES);
        if (error == NULL) result = removed ? OK : NOT_FOUND;
    } else if (strcmp(argv[1], "store") == 0) {
        char token[68] = {0}; /* 66 bytes, one LF, one terminator. */
        if (fgets(token, sizeof(token), stdin) != NULL && strlen(token) == 67 &&
            token[66] == '\n' && getc(stdin) == EOF && !ferror(stdin)) {
            token[66] = '\0';
            if (g_regex_match_simple("^[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}$", token, 0, 0) &&
                secret_password_store_sync(&schema, SECRET_COLLECTION_DEFAULT, "Outerlock owner login",
                                           token, NULL, &error, OWNER_ATTRIBUTES)) result = OK;
        }
        explicit_bzero(token, sizeof(token));
    }
    g_clear_error(&error);
    return result;
}
