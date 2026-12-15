import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import type { AppConfig } from '../shared/types';
import { defaultConfig, parseConfig } from './config';
import { VigilError, toVigilError } from './errors';

/** Optional encryption for secrets at rest (Electron's safeStorage in the app). */
export interface SecretCipher {
  available(): boolean;
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
}

const ENC_PREFIX = 'enc:v1:';

export interface LoadResult {
  config: AppConfig;
  /** Set when the stored file could not be used and defaults were loaded. */
  warning?: string;
}

/**
 * Reads and writes the config file. Writes are atomic (temp file + rename),
 * passwords are encrypted when a cipher is available, and a corrupt file is
 * moved aside instead of crashing the app.
 */
export class ConfigStore {
  constructor(
    private readonly path: string,
    private readonly cipher?: SecretCipher,
  ) {}

  async load(): Promise<LoadResult> {
    let raw: string;
    try {
      raw = await fs.readFile(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { config: defaultConfig() };
      throw toVigilError(err, `Reading ${this.path}`);
    }
    try {
      const data = JSON.parse(raw) as unknown;
      return { config: parseConfig(this.revealSecrets(data)) };
    } catch (err) {
      const backup = `${this.path}.broken-${Date.now()}`;
      await fs.rename(this.path, backup).catch(() => undefined);
      const reason = err instanceof SyntaxError ? 'it is not valid JSON' : toVigilError(err).message;
      return {
        config: defaultConfig(),
        warning: `Your settings could not be loaded because ${reason}. They were moved to ${backup} and defaults are in use.`,
      };
    }
  }

  async save(config: AppConfig): Promise<AppConfig> {
    const valid = parseConfig(config);
    const tmp = `${this.path}.tmp-${process.pid}`;
    try {
      await fs.mkdir(dirname(this.path), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(this.hideSecrets(valid), null, 2), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, this.path);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw new VigilError('UNKNOWN', `Could not save settings: ${toVigilError(err).message}`, { cause: err });
    }
    return valid;
  }

  private mapSecrets(cfg: AppConfig, fn: (s: string) => string): AppConfig {
    return {
      ...cfg,
      servers: cfg.servers.map((s) => ({
        ...s,
        password: s.password ? fn(s.password) : s.password,
        proxy: { ...s.proxy, password: s.proxy.password ? fn(s.proxy.password) : s.proxy.password },
      })),
    };
  }

  private hideSecrets(cfg: AppConfig): AppConfig {
    const c = this.cipher;
    if (!c?.available()) return cfg;
    return this.mapSecrets(cfg, (s) => ENC_PREFIX + c.encrypt(s));
  }

  private revealSecrets(data: unknown): unknown {
    const cfg = data as AppConfig;
    if (!cfg || !Array.isArray(cfg.servers)) return data;
    return this.mapSecrets(
      { ...cfg, servers: cfg.servers.map((s) => ({ ...s, proxy: s.proxy ?? ({} as AppConfig['servers'][0]['proxy']) })) },
      (s) => {
        if (!s.startsWith(ENC_PREFIX)) return s;
        if (!this.cipher?.available()) {
          throw new VigilError('CONFIG_INVALID', 'stored passwords are encrypted but the system keychain is unavailable');
        }
        return this.cipher.decrypt(s.slice(ENC_PREFIX.length));
      },
    );
  }
}
