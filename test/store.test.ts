import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/core/config';
import { ConfigStore, type SecretCipher } from '../src/core/store';
import { serverConfig } from './helpers/factories';

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vigil-'));
  file = join(dir, 'sub', 'config.json');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const rot13: SecretCipher = {
  available: () => true,
  encrypt: (s) => Buffer.from(s).toString('base64'),
  decrypt: (s) => Buffer.from(s, 'base64').toString(),
};

describe('ConfigStore', () => {
  it('returns defaults when no file exists', async () => {
    expect(await new ConfigStore(file).load()).toEqual({ config: defaultConfig() });
  });

  it('round-trips a config, creating the directory', async () => {
    const store = new ConfigStore(file);
    const cfg = { ...defaultConfig(), servers: [serverConfig()] };
    await store.save(cfg);
    expect((await store.load()).config).toEqual(cfg);
  });

  it('encrypts passwords at rest when a cipher is available', async () => {
    const store = new ConfigStore(file, rot13);
    const s = serverConfig({ password: 'hunter2', proxy: { enabled: true, host: 'p', port: 1080, password: 'px' } });
    await store.save({ ...defaultConfig(), servers: [s] });
    const raw = await readFile(file, 'utf8');
    expect(raw).not.toContain('hunter2');
    expect(raw).toContain('enc:v1:');
    expect((await store.load()).config.servers[0]).toMatchObject({ password: 'hunter2', proxy: { password: 'px' } });
  });

  it('refuses to save an invalid config', async () => {
    await expect(new ConfigStore(file).save({ ...defaultConfig(), servers: [serverConfig({ url: 'nope' })] })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it('moves a corrupt file aside and falls back to defaults', async () => {
    const store = new ConfigStore(file);
    await store.save(defaultConfig());
    await writeFile(file, '{ broken');
    const r = await store.load();
    expect(r.config).toEqual(defaultConfig());
    expect(r.warning).toMatch(/not valid JSON/);
    const files = await readdir(join(dir, 'sub'));
    expect(files.some((f) => f.startsWith('config.json.broken-'))).toBe(true);
  });

  it('moves aside a file that fails validation', async () => {
    await new ConfigStore(file).save(defaultConfig());
    await writeFile(file, JSON.stringify({ settings: { pollIntervalSeconds: -1 } }));
    const r = await new ConfigStore(file).load();
    expect(r.warning).toMatch(/pollIntervalSeconds/);
  });

  it('warns when encrypted secrets cannot be decrypted', async () => {
    await new ConfigStore(file, rot13).save({ ...defaultConfig(), servers: [serverConfig()] });
    const r = await new ConfigStore(file).load();
    expect(r.warning).toMatch(/keychain is unavailable/);
  });
});
