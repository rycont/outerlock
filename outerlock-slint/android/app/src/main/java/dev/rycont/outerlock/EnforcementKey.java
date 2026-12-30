package dev.rycont.outerlock;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.math.BigInteger;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import org.json.JSONObject;

/** Staged enrollment helper. No provisional policy or receipt is enabled by this class. */
final class EnforcementKey {
    private static final String ALIAS="outerlock-enforcement-v1";
    private static final int B64=Base64.NO_PADDING|Base64.NO_WRAP|Base64.URL_SAFE;

    static synchronized String publicJwk() throws Exception {
        KeyStore store=KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if(!store.containsAlias(ALIAS)) {
            KeyPairGenerator generator=KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC,"AndroidKeyStore");
            generator.initialize(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .build());
            generator.generateKeyPair();
        }
        ECPublicKey key=(ECPublicKey) store.getCertificate(ALIAS).getPublicKey();
        if(key.getParams().getCurve().getField().getFieldSize()!=256) throw new IllegalStateException();
        return new JSONObject().put("kty","EC").put("crv","P-256")
            .put("x",coordinate(key.getW().getAffineX())).put("y",coordinate(key.getW().getAffineY())).toString();
    }

    private static String coordinate(BigInteger value) {
        byte[] encoded=value.toByteArray(), fixed=new byte[32];
        int count=Math.min(encoded.length,fixed.length);
        if(value.signum()<0||value.bitLength()>256) throw new IllegalArgumentException();
        System.arraycopy(encoded,encoded.length-count,fixed,fixed.length-count,count);
        return Base64.encodeToString(fixed,B64);
    }
}
