/**
 * The one place renderer preferences are read and written (Wave 1.9).
 *
 * Preferences live in `localStorage`, which is per Electron profile but shared by
 * every window, every instance started on that profile, and the user's own past
 * sessions. Two failure shapes follow from writing it directly, and both have been
 * seen in this app:
 *
 * 1. **A derived value looks like a choice.** A default, a clamp, or a value
 *    migrated from an older key is not something the user picked. Written plainly,
 *    the next reader — another window, a newer build, the same user a week later —
 *    cannot tell the two apart, so a "defaults put it back" bug reads as "my
 *    setting keeps resetting itself". A write therefore says whether it is
 *    **provisional**: a provisional value is one *this* client derived, and any
 *    later real write silently replaces it without a prompt or a merge.
 * 2. **A failed write becomes a crash or a silent lie.** `localStorage` throws on a
 *    full quota, in a private window, and when the profile disables it. Persistence
 *    here is best-effort by contract: a read that cannot parse returns "absent",
 *    a write that cannot land is dropped, and neither breaks the caller.
 *
 * `readKey` / `readJsonKey` / `writeKey` / `writeJsonKey` / `removeKey` are the
 * whole surface. Storage is injectable so a test can drive a fake without a
 * browser; production callers pass nothing and get `globalThis.localStorage`.
 *
 * The provisional marker is a sibling key, `<key>#provisional`, holding `"1"`. A
 * sibling rather than a wrapper object keeps every existing value's on-disk shape
 * unchanged — these keys are read by shipped builds, and a user is allowed to
 * downgrade.
 */

/** The slice of `Storage` this module uses; injected in tests. */
export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  /** Optional: a storage that cannot remove simply leaves the marker behind. */
  removeItem?(key: string): void;
};

/** Suffix of the sibling key that marks a value as derived rather than chosen. */
export const PROVISIONAL_SUFFIX = "#provisional";

export type WriteOptions = {
  /**
   * True when the value was derived by this client (a default, a clamp, a
   * migration) rather than chosen by the user.
   */
  provisional?: boolean;
  /** Injected storage; `null` disables persistence, `undefined` uses the default. */
  storage?: StorageLike | null;
};

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage === null) return null;
  if (storage) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    // Access itself can throw when the profile blocks storage.
    return null;
  }
}

const provisionalKey = (key: string): string => `${key}${PROVISIONAL_SUFFIX}`;

/** The raw stored string, or null when absent, unreadable, or storage is off. */
export function readKey(key: string, storage?: StorageLike | null): string | null {
  const target = resolveStorage(storage);
  if (!target) return null;
  try {
    return target.getItem(key);
  } catch {
    return null;
  }
}

/**
 * A stored JSON value that passes `validate`, or null.
 *
 * Malformed JSON is "absent", not an exception: a preference written by a newer or
 * older build must never break a reader.
 */
export function readJsonKey<T>(
  key: string,
  validate: (value: unknown) => T | null,
  storage?: StorageLike | null,
): T | null {
  const raw = readKey(key, storage);
  if (raw === null) return null;
  try {
    return validate(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Store a value, best effort, recording whether it was provisional.
 *
 * A real (non-provisional) write clears the marker: from then on the value is a
 * user choice and nothing may replace it silently.
 */
export function writeKey(key: string, value: string, options: WriteOptions = {}): void {
  const target = resolveStorage(options.storage);
  if (!target) return;
  try {
    target.setItem(key, value);
    if (options.provisional) target.setItem(provisionalKey(key), "1");
    else target.removeItem?.(provisionalKey(key));
  } catch {
    // Best effort: a full or blocked quota must not break the caller.
  }
}

export function writeJsonKey(key: string, value: unknown, options: WriteOptions = {}): void {
  writeKey(key, JSON.stringify(value), options);
}

/** Drop a value and its provisional marker. */
export function removeKey(key: string, storage?: StorageLike | null): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.removeItem?.(key);
    target.removeItem?.(provisionalKey(key));
  } catch {
    // Best effort.
  }
}

/**
 * Whether the stored value was derived by a client rather than chosen by the user.
 *
 * A reader that can see the real answer somewhere else (another instance, the
 * host) may prefer it over a provisional local value; it must **not** prefer it
 * over a real one.
 */
export function isProvisional(key: string, storage?: StorageLike | null): boolean {
  return readKey(provisionalKey(key), storage) === "1";
}
