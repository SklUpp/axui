package dev.axui.bridge;

import android.content.Context;
import android.content.SharedPreferences;

import java.security.SecureRandom;

/** Persists the 16-hex bridge token in private SharedPreferences. */
final class TokenStore {
    private static final String PREFS = "axbridge";
    private static final String KEY = "token";
    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private static final Object LOCK = new Object();

    private final SharedPreferences prefs;

    TokenStore(Context context) {
        this.prefs = context.getApplicationContext()
                .getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    String get() {
        // One lock across instances: MainActivity and AxService may race on first start.
        synchronized (LOCK) {
            String token = prefs.getString(KEY, null);
            if (isValid(token)) {
                return token;
            }
            String generated = generate();
            // commit() is synchronous so a second instance cannot mint another token.
            prefs.edit().putString(KEY, generated).commit();
            return generated;
        }
    }

    private static boolean isValid(String token) {
        if (token == null || token.length() != 16) {
            return false;
        }
        for (int i = 0; i < token.length(); i++) {
            char c = token.charAt(i);
            boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!hex) {
                return false;
            }
        }
        return true;
    }

    private static String generate() {
        SecureRandom random = new SecureRandom();
        char[] out = new char[16];
        for (int i = 0; i < out.length; i++) {
            out[i] = HEX[random.nextInt(HEX.length)];
        }
        return new String(out);
    }
}
