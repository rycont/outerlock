// Android needs this to trust the passkey origin for the app.
export const ASSETLINKS = JSON.stringify([
    {
        relation: [
            'delegate_permission/common.get_login_creds',
            'delegate_permission/common.handle_all_urls',
        ],
        target: {
            namespace: 'android_app',
            package_name: 'dev.rycont.outerlock',
            sha256_cert_fingerprints: [
                '50:D3:FC:A1:1F:AE:B1:45:90:08:21:EF:77:01:F0:1F:D1:9F:66:2E:4A:40:4B:93:BD:84:24:DE:80:E9:BB:16',
            ],
        },
    },
])
