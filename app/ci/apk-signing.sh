# Sourced by the production and diagnostic release jobs. Never enables tracing.
# The new PKCS#12 uses the same password for its store and its one key entry.
export_apk_certificate() {
  keytool -exportcert -rfc -storetype PKCS12 -keystore "$1" -alias "$APK_SIGNING_ALIAS" \
    -storepass:env APK_STORE_PW >"$2"
}

apk_cert_sha256() {
  openssl x509 -in "$1" -outform DER | sha256sum | cut -d' ' -f1
}

export_release_key() {
  local store="$1" cert="$2" key="$3"
  openssl pkcs12 -in "$store" -nocerts -noenc -passin env:APK_STORE_PW \
    | openssl pkey -out "$key"
  # Refuse to sign if the extracted key is not the one behind the selected APK alias.
  cmp -s <(openssl x509 -in "$cert" -pubkey -noout | openssl pkey -pubin -outform DER) \
         <(openssl pkey -in "$key" -pubout -outform DER)
}

sign_and_verify_apk() {
  local store="$1" cert="$2" source="$3" output="$4" signer_report fingerprints
  local apksigner="$ANDROID_HOME/build-tools/36.0.0/apksigner"
  "$apksigner" sign --ks "$store" --ks-type PKCS12 --ks-key-alias "$APK_SIGNING_ALIAS" \
    --ks-pass env:APK_STORE_PW --key-pass env:APK_STORE_PW --out "$output" "$source"
  signer_report=$("$apksigner" verify --print-certs "$output")
  fingerprints=$(printf '%s\n' "$signer_report" | sed -nE 's/^Signer #[0-9]+ certificate SHA-256 digest: ([0-9a-f]+)$/\1/p')
  # Exact match also rejects multiple signer entries.
  test "$fingerprints" = "$(apk_cert_sha256 "$cert")"
}
