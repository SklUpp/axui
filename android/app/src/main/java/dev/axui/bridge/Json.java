package dev.axui.bridge;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Small unchecked wrappers around org.json. Android's JSONObject.put(String, Object)
 * is a checked API; catching Exception keeps the call sites readable while still
 * surfacing programming errors as unchecked exceptions.
 */
final class Json {
    private Json() {
    }

    static JSONObject obj() {
        return new JSONObject();
    }

    static JSONArray arr() {
        return new JSONArray();
    }

    static JSONObject put(JSONObject object, String key, Object value) {
        try {
            object.put(key, value == null ? JSONObject.NULL : value);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
        return object;
    }

    static JSONArray add(JSONArray array, Object value) {
        try {
            array.put(value == null ? JSONObject.NULL : value);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
        return array;
    }

    /** Returns null when absent or not a string. */
    static String optString(JSONObject object, String key) {
        if (object == null) {
            return null;
        }
        Object value = object.opt(key);
        return value instanceof String ? (String) value : null;
    }

    /** Returns null when absent or not an integral number. */
    static Integer optInt(JSONObject object, String key) {
        if (object == null) {
            return null;
        }
        Object value = object.opt(key);
        if (!(value instanceof Number)) {
            return null;
        }
        double d = ((Number) value).doubleValue();
        if (Double.isNaN(d) || Double.isInfinite(d) || d != Math.rint(d)) {
            return null;
        }
        long l = (long) d;
        if (l < Integer.MIN_VALUE || l > Integer.MAX_VALUE) {
            return null;
        }
        return Integer.valueOf((int) l);
    }

    /** Returns null when absent or not a number. */
    static Double optDouble(JSONObject object, String key) {
        if (object == null) {
            return null;
        }
        Object value = object.opt(key);
        if (!(value instanceof Number)) {
            return null;
        }
        return Double.valueOf(((Number) value).doubleValue());
    }

    /** Returns null when absent or not a boolean. */
    static Boolean optBool(JSONObject object, String key) {
        if (object == null) {
            return null;
        }
        Object value = object.opt(key);
        return value instanceof Boolean ? (Boolean) value : null;
    }

    /** Returns null when absent or not an object. */
    static JSONObject optObj(JSONObject object, String key) {
        if (object == null) {
            return null;
        }
        Object value = object.opt(key);
        return value instanceof JSONObject ? (JSONObject) value : null;
    }

    /** Returns null when absent or not an array. */
    static JSONArray optArr(JSONObject object, String key) {
        if (object == null) {
            return null;
        }
        Object value = object.opt(key);
        return value instanceof JSONArray ? (JSONArray) value : null;
    }
}
