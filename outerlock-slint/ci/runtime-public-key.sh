#!/usr/bin/env bash
# The launcher and the Android bootstrap bake the release public key in at
# compile time, so both build jobs need it. It is public information: the key
# comes from the APK signing certificate, which ships inside every APK.
set -euo pipefail
# The certificate is committed; a caller can point at another copy.
: "${APK_CERT:=android/apk-signing-cert.pem}"
test -f "$APK_CERT"
openssl x509 -in "$APK_CERT" -pubkey -noout |
  openssl pkey -pubin -outform DER | base64 -w0 | tr '+/' '-_' | tr -d '='
