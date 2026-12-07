/**
 * KV-backed storage for Firecrawl API keys.
 *
 * Keys live ONLY in the FIRECRAWL_KEYS_KV namespace, under the single KV
 * key "keys" (a JSON array). No Worker secrets, no env vars, no files.
 * Adding a key is append-only: existing keys are never re-entered.
 */

export type StoredKey = {
  id: string;
  value: string;
  enabled: boolean;
  createdAt: number;
};

const KEYS_KV_KEY = 'keys';

/** Round-robin cursor. Module-level so it survives across requests in one isolate. */
let roundRobinCursor = 0;

/** Test hook: reset the rotation cursor. */
export function __resetKeyRotationForTests(): void {
  roundRobinCursor = 0;
}

export class KeyStore {
  constructor(private kv: KVNamespace) {}

  private async load(): Promise<StoredKey[]> {
    const raw = await this.kv.get(KEYS_KV_KEY, 'json');
    if (raw === null || raw === undefined) return [];
    if (typeof raw === 'string') {
      try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) ? (parsed as StoredKey[]) : [];
      } catch {
        return [];
      }
    }
    return Array.isArray(raw) ? (raw as StoredKey[]) : [];
  }

  private async save(keys: StoredKey[]): Promise<void> {
    await this.kv.put(KEYS_KV_KEY, JSON.stringify(keys));
  }

  /** All stored keys, in the order they were added. Full values included. */
  async list(): Promise<StoredKey[]> {
    return this.load();
  }

  /**
   * Append a key. Trims whitespace, rejects blanks, and returns the existing
   * entry instead of storing a duplicate value.
   */
  async add(value: string): Promise<StoredKey> {
    const trimmed = value.trim();
    if (!trimmed) throw new Error('API key must not be empty');
    const keys = await this.load();
    const existing = keys.find((k) => k.value === trimmed);
    if (existing) return existing;
    const entry: StoredKey = {
      id: crypto.randomUUID(),
      value: trimmed,
      enabled: true,
      createdAt: Date.now(),
    };
    keys.push(entry);
    await this.save(keys);
    return entry;
  }

  /** Remove one key by id. Returns false when the id is unknown. */
  async remove(id: string): Promise<boolean> {
    const keys = await this.load();
    const kept = keys.filter((k) => k.id !== id);
    if (kept.length === keys.length) return false;
    await this.save(kept);
    return true;
  }

  /** Enable/disable one key. Returns the updated entry, or undefined when unknown. */
  async setEnabled(id: string, enabled: boolean): Promise<StoredKey | undefined> {
    const keys = await this.load();
    const entry = keys.find((k) => k.id === id);
    if (!entry) return undefined;
    entry.enabled = enabled;
    await this.save(keys);
    return entry;
  }

  /** Next enabled key in round-robin order, or undefined when none are enabled. */
  async nextEnabled(): Promise<StoredKey | undefined> {
    return (await this.takeRotation())[0];
  }

  /**
   * Enabled keys in rotation order for one independent call; advances the
   * cursor by one so the next call starts at the next key.
   */
  async takeRotation(): Promise<StoredKey[]> {
    const enabled = (await this.load()).filter((k) => k.enabled);
    if (enabled.length === 0) return [];
    const start = roundRobinCursor % enabled.length;
    roundRobinCursor = (roundRobinCursor + 1) % enabled.length;
    return [...enabled.slice(start), ...enabled.slice(0, start)];
  }
}
