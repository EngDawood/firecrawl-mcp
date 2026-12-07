import { describe, it, expect, beforeEach } from 'vitest';
import { FakeKV } from './helpers';
import { KeyStore, __resetKeyRotationForTests } from '../src/keyStore';

describe('KeyStore (KV-backed, append-only)', () => {
  let kv: FakeKV;
  let store: KeyStore;

  beforeEach(() => {
    kv = new FakeKV();
    store = new KeyStore(kv as unknown as KVNamespace);
    __resetKeyRotationForTests();
  });

  it('starts empty', async () => {
    expect(await store.list()).toEqual([]);
    expect(await store.nextEnabled()).toBeUndefined();
  });

  it('add stores a key and list shows the FULL value', async () => {
    const added = await store.add('fc-first-key-123');
    expect(added.value).toBe('fc-first-key-123');
    expect(added.enabled).toBe(true);
    expect(added.id).toBeTruthy();
    const all = await store.list();
    expect(all).toHaveLength(1);
    expect(all[0].value).toBe('fc-first-key-123');
  });

  it('add is append-only: adding a second key never requires re-entering the first', async () => {
    await store.add('fc-key-one');
    await store.add('fc-key-two');
    const values = (await store.list()).map((k) => k.value);
    expect(values).toEqual(['fc-key-one', 'fc-key-two']);
  });

  it('add rejects empty/blank values and ignores surrounding whitespace', async () => {
    await expect(store.add('   ')).rejects.toThrow();
    const added = await store.add('  fc-trimmed  ');
    expect(added.value).toBe('fc-trimmed');
  });

  it('add dedupes an identical value instead of storing it twice', async () => {
    const first = await store.add('fc-dup');
    const second = await store.add('fc-dup');
    expect(second.id).toBe(first.id);
    expect(await store.list()).toHaveLength(1);
  });

  it('remove deletes only that key', async () => {
    const a = await store.add('fc-a');
    await store.add('fc-b');
    expect(await store.remove(a.id)).toBe(true);
    expect((await store.list()).map((k) => k.value)).toEqual(['fc-b']);
    expect(await store.remove('no-such-id')).toBe(false);
  });

  it('setEnabled disables a key and excludes it from rotation', async () => {
    const a = await store.add('fc-a');
    const b = await store.add('fc-b');
    await store.setEnabled(a.id, false);
    const listed = await store.list();
    expect(listed.find((k) => k.id === a.id)?.enabled).toBe(false);
    // rotation only ever returns the enabled key
    for (let i = 0; i < 4; i++) {
      expect((await store.nextEnabled())?.value).toBe('fc-b');
    }
    await store.setEnabled(a.id, true);
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) seen.add((await store.nextEnabled())!.value);
    expect(seen).toEqual(new Set(['fc-a', 'fc-b']));
  });

  it('nextEnabled round-robins across enabled keys in order', async () => {
    await store.add('fc-1');
    await store.add('fc-2');
    await store.add('fc-3');
    const order = [];
    for (let i = 0; i < 6; i++) order.push((await store.nextEnabled())?.value);
    expect(order).toEqual(['fc-1', 'fc-2', 'fc-3', 'fc-1', 'fc-2', 'fc-3']);
  });

  it('takeRotation returns enabled keys starting at the cursor and advances it by one', async () => {
    await store.add('fc-1');
    await store.add('fc-2');
    await store.add('fc-3');
    expect((await store.takeRotation()).map((k) => k.value)).toEqual(['fc-1', 'fc-2', 'fc-3']);
    expect((await store.takeRotation()).map((k) => k.value)).toEqual(['fc-2', 'fc-3', 'fc-1']);
    expect((await store.takeRotation()).map((k) => k.value)).toEqual(['fc-3', 'fc-1', 'fc-2']);
    expect(await store.takeRotation()).toHaveLength(3);
  });

  it('keys persist in KV as JSON under one key', async () => {
    await store.add('fc-persist');
    const raw = await kv.get('keys', 'text');
    expect(typeof raw).toBe('string');
    const parsed = JSON.parse(raw as string) as unknown[];
    expect(parsed).toHaveLength(1);
  });
});
