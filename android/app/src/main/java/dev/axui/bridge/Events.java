package dev.axui.bridge;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;

/**
 * Ring buffer of the last 200 events plus a long-poll view.
 * Event ids are monotonically increasing for the lifetime of the service.
 */
final class Events {
    static final int CAPACITY = 200;
    static final long MAX_WAIT_MS = 25000L;

    private static final class Item {
        final long id;
        final JSONObject json;

        Item(long id, JSONObject json) {
            this.id = id;
            this.json = json;
        }
    }

    private final ArrayDeque<Item> items = new ArrayDeque<>();
    private long nextId = 1;

    synchronized JSONObject add(String kind, JSONObject data) {
        long id = nextId++;
        JSONObject event = Json.obj();
        Json.put(event, "id", id);
        Json.put(event, "kind", kind);
        Json.put(event, "ts", System.currentTimeMillis());
        Json.put(event, "data", data != null ? data : Json.obj());
        items.addLast(new Item(id, event));
        while (items.size() > CAPACITY) {
            items.removeFirst();
        }
        notifyAll();
        return event;
    }

    /** Oldest retained id, or 0 while the ring is empty. */
    synchronized long oldestId() {
        Item first = items.peekFirst();
        return first == null ? 0L : first.id;
    }

    /**
     * Returns a `{gap:true, oldest, next}` notice when `since` predates the
     * retained ring, or when it comes from a previous service life (event ids
     * reset to 1). `next` is the cursor to resume from.
     */
    synchronized JSONObject gap(long since) {
        long oldest = oldestId();
        long newest = nextId - 1L;
        if (since > newest) {
            // The cursor is ahead of this ring; replay what the new life kept.
            return notice(oldest, oldest <= 1L ? 0L : oldest - 1L);
        }
        if (since <= 0L || oldest <= 1L || since >= oldest - 1L) {
            return null;
        }
        return notice(oldest, oldest - 1L);
    }

    private static JSONObject notice(long oldest, long next) {
        JSONObject out = Json.obj();
        Json.put(out, "gap", true);
        Json.put(out, "oldest", oldest);
        Json.put(out, "next", next);
        return out;
    }

    /** Wakes every long-poll/stream wait, e.g. when the server stops. */
    synchronized void wakeAll() {
        notifyAll();
    }

    /**
     * Returns events with id > since. When none are available and waitMs > 0,
     * holds the calling thread until an event arrives or the wait expires
     * (25000 ms cap).
     */
    synchronized JSONObject page(long since, long waitMs) {
        return page(since, waitMs, MAX_WAIT_MS);
    }

    /**
     * Same as {@link #page(long, long)} but with an explicit wait cap, so the
     * SSE stream can use its heartbeat interval without raising the long-poll
     * endpoint's documented 25000 ms limit.
     */
    synchronized JSONObject page(long since, long waitMs, long maxWaitMs) {
        long effectiveSince = Math.max(0L, since);
        long limit = Math.max(0L, Math.min(waitMs, maxWaitMs));
        long deadline = System.currentTimeMillis() + limit;
        while (true) {
            JSONArray found = new JSONArray();
            long next = effectiveSince;
            for (Item item : items) {
                if (item.id > effectiveSince) {
                    Json.add(found, item.json);
                    next = item.id;
                }
            }
            if (found.length() > 0 || limit == 0L) {
                return page(found, next);
            }
            long remaining = deadline - System.currentTimeMillis();
            if (remaining <= 0L) {
                return page(found, effectiveSince);
            }
            try {
                wait(remaining);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return page(found, effectiveSince);
            }
        }
    }

    private static JSONObject page(JSONArray events, long next) {
        JSONObject out = Json.obj();
        Json.put(out, "events", events);
        Json.put(out, "next", next);
        return out;
    }
}
