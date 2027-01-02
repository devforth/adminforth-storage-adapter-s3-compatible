import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';

const afLogger = vi.hoisted(() => ({ warn: vi.fn(), debug: vi.fn(), error: vi.fn(), info: vi.fn() }));
// a zero grace period: every marker with a past timestamp is expired
vi.mock('adminforth', () => ({ afLogger, convertPeriodToSeconds: () => 0 }));

const OPTIONS = { bucket: 'test-bucket', region: 'auto', endpoint: 'https://account.r2.cloudflarestorage.com', accessKeyId: 'AKIATEST', secretAccessKey: 'secret' };

// an in-memory store that lists keys sorted, as every key-value adapter does
function memoryStore(keys: string[]) {
  const store = new Map(keys.map((key) => [key, '1']));
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
    listByPrefix: async (prefix: string, limit: number) => [...store.keys()].filter((key) => key.startsWith(prefix)).sort()
      .slice(0, limit).map((key) => ({ [key]: store.get(key)! })),
  };
}

async function adapterWith(keys: string[], send: (command: any) => Promise<unknown>) {
  const Adapter = (await import('../index.js')).default;
  const cleanupKeyValueAdapter = memoryStore(keys);
  const adapter: any = new Adapter({ ...OPTIONS, cleanupKeyValueAdapter } as any);
  // a real client, because upload URLs are signed with it, only the calls to the storage are replaced
  const client = Object.assign(new S3Client({ region: OPTIONS.region, credentials: OPTIONS }), { send });
  adapter.getClient = () => client;
  return { adapter, store: cleanupKeyValueAdapter.store };
}

const marker = (date: string, i: number) => `clean=true||${date}||file-${String(i).padStart(4, '0')}`;

describe('runCleanup', () => {
  it('clears an expired backlog larger than one batch in one run', async () => {
    const send = vi.fn(async () => ({}));
    const { adapter, store } = await adapterWith(Array.from({ length: 250 }, (_, i) => marker('2020-01-01T00:00:00.000Z', i)), send);

    await adapter.runCleanup();

    expect(send).toHaveBeenCalledTimes(250);
    expect(store.size).toBe(0);
  });

  it('stops at the first marker still in the grace period', async () => {
    const send = vi.fn(async () => ({}));
    const expired = Array.from({ length: 150 }, (_, i) => marker('2020-01-01T00:00:00.000Z', i));
    const fresh = Array.from({ length: 150 }, (_, i) => marker('2999-01-01T00:00:00.000Z', i));
    const { adapter, store } = await adapterWith([...expired, ...fresh], send);

    await adapter.runCleanup();

    expect(send).toHaveBeenCalledTimes(150);
    expect([...store.keys()]).toEqual(fresh);
  });

  it('counts the grace period from the last mark, not from the upload', async () => {
    const send = vi.fn(async () => ({}));
    const { adapter, store } = await adapterWith([], send);
    vi.useFakeTimers({ now: new Date('2020-01-01T00:00:00.000Z') });
    await adapter.markKeyForDeletion('a.png'); // the upload
    await adapter.markKeyForNotDeletion('a.png'); // the save of the record
    vi.setSystemTime('2999-01-01T00:00:00.000Z');
    await adapter.markKeyForDeletion('a.png'); // the delete of the record
    vi.useRealTimers();

    await adapter.runCleanup();
    expect(send).not.toHaveBeenCalled();
    expect([...store.keys()].filter((key) => key.startsWith('clean=true||'))).toEqual(['clean=true||2999-01-01T00:00:00.000Z||a.png']);

    vi.useFakeTimers({ now: new Date('2999-01-02T00:00:00.000Z') });
    await adapter.runCleanup();
    vi.useRealTimers();
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
  });

  it('keeps a new upload to the path of a deleted file for its own grace period', async () => {
    const send = vi.fn(async () => ({}));
    const { adapter, store } = await adapterWith([], send);
    vi.useFakeTimers({ now: new Date('2020-01-01T00:00:00.000Z') });
    await adapter.markKeyForDeletion('a.png');
    vi.setSystemTime('2999-01-01T00:00:00.000Z');
    await adapter.getUploadSignedUrl('a.png', 'image/png');
    vi.useRealTimers();

    await adapter.runCleanup();
    expect(send).not.toHaveBeenCalled();
    expect([...store.keys()].filter((key) => key.startsWith('clean=true||'))).toEqual(['clean=true||2999-01-01T00:00:00.000Z||a.png']);
  });

  it('does not loop forever when the storage refuses every delete', async () => {
    const send = vi.fn(async () => { throw new Error('storage down'); });
    const { adapter, store } = await adapterWith(Array.from({ length: 250 }, (_, i) => marker('2020-01-01T00:00:00.000Z', i)), send);

    await adapter.runCleanup();

    expect(send).toHaveBeenCalledTimes(100);
    expect(store.size).toBe(250);
  });
});

describe('upload URL and the cleanup', () => {
  const KEY = 'game_images/chess.png';

  // keys the cleanup deletes from the storage when the grace period of all markers is over
  async function cleanedUp(steps: (adapter: any) => Promise<void>) {
    const send = vi.fn(async (_command: any) => ({}));
    const { adapter } = await adapterWith([], send);
    await steps(adapter);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2999-01-01'));
    await adapter.runCleanup();
    return send.mock.calls.map(([command]) => command.input.Key);
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the file of a saved record when a new upload URL is issued for the same key', async () => {
    expect(await cleanedUp(async (adapter) => {
      await adapter.getUploadSignedUrl(KEY, 'image/png');
      await adapter.markKeyForNotDeletion(KEY);
      await adapter.getUploadSignedUrl(KEY, 'image/png');
    })).toEqual([]);
  });

  it('deletes an upload that no record was saved with', async () => {
    expect(await cleanedUp(async (adapter) => {
      await adapter.getUploadSignedUrl(KEY, 'image/png');
    })).toEqual([KEY]);
  });

  it('deletes the file of a saved record after it is marked for deletion', async () => {
    expect(await cleanedUp(async (adapter) => {
      await adapter.markKeyForNotDeletion(KEY);
      await adapter.markKeyForDeletion(KEY);
    })).toEqual([KEY]);
  });
});
