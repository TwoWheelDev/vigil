import { z } from 'zod';
import type { AppConfig, CustomAction, ServerConfig } from '../shared/types';
import { validateAction } from './actions';
import { UI_SCALE_MAX, UI_SCALE_MIN } from '../shared/ui';
import { VigilError } from './errors';
import { defaultFilters, validateFilters } from './filters';

const regexFilter = z
  .object({ enabled: z.boolean().default(false), pattern: z.string().default(''), reverse: z.boolean().default(false) })
  .prefault({});

const defaults = defaultFilters();
const bool = (v: boolean) => z.boolean().default(v);

export const filterSchema = z
  .object({
    hideDownHosts: bool(defaults.hideDownHosts),
    hideUnreachableHosts: bool(false),
    hidePendingHosts: bool(false),
    hideFlappingHosts: bool(false),
    hideCriticalServices: bool(false),
    hideWarningServices: bool(false),
    hideUnknownServices: bool(false),
    hidePendingServices: bool(false),
    hideFlappingServices: bool(false),
    hideAcknowledged: bool(false),
    hideNotificationsDisabled: bool(false),
    hideChecksDisabled: bool(false),
    hideDowntime: bool(false),
    hideServicesOnAcknowledgedHosts: bool(false),
    hideServicesOnDownHosts: bool(false),
    hideServicesOnUnreachableHosts: bool(false),
    hideServicesOnDowntimeHosts: bool(false),
    hideSoftStateHosts: bool(false),
    hideSoftStateServices: bool(false),
    minDurationSeconds: z.number().int().min(0).default(0),
    regex: z
      .object({
        host: regexFilter,
        service: regexFilter,
        statusInformation: regexFilter,
        duration: regexFilter,
        attempt: regexFilter,
        groups: regexFilter,
      })
      .prefault({}),
  })
  .prefault({});

export const proxySchema = z
  .object({
    enabled: z.boolean().default(false),
    host: z.string().default(''),
    port: z.number().int().min(1).max(65535).default(1080),
    username: z.string().optional(),
    password: z.string().optional(),
    remoteDns: z.boolean().default(true),
  })
  .prefault({})
  .refine((p) => !p.enabled || p.host.trim() !== '', { message: 'Proxy host is required when the proxy is enabled' });

export const serverSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1, 'Server name is required'),
  type: z.enum(['icinga1', 'icinga2', 'icingaweb2']),
  enabled: z.boolean().default(true),
  url: z.url({ protocol: /^https?$/, error: 'Server URL must be a valid http(s) URL' }),
  username: z.string().default(''),
  password: z.string().default(''),
  insecureTls: z.boolean().default(false),
  caCert: z.string().optional(),
  timeoutMs: z.number().int().min(1000).max(300000).default(15000),
  proxy: proxySchema,
  webUiUrl: z.string().optional(),
  dateFormat: z.enum(['us', 'euro', 'iso8601', 'strict-iso8601']).optional(),
  icingaWebBackend: z.enum(['icingadb', 'monitoring']).optional(),
});

export const actionSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1, 'Action name is required'),
  enabled: z.boolean().default(true),
  type: z.enum(['command', 'url']).default('command'),
  command: z.string().min(1, 'Action command is required'),
  args: z.array(z.string()).default([]),
  target: z.enum(['host', 'service', 'both']).default('both'),
  serverIds: z.array(z.string()).default([]),
  hostPattern: z.string().optional(),
  servicePattern: z.string().optional(),
  timeoutMs: z.number().int().min(100).max(3600000).default(30000),
});

export const configSchema = z.object({
  version: z.literal(1).default(1),
  settings: z
    .object({
      pollIntervalSeconds: z.number().int().min(5).max(3600).default(60),
      notifyOnNewProblems: z.boolean().default(true),
      playSound: z.boolean().default(false),
      startMinimized: z.boolean().default(false),
      theme: z.enum(['system', 'light', 'dark']).default('system'),
      uiScale: z.number().int().min(UI_SCALE_MIN).max(UI_SCALE_MAX).default(100),
      acknowledge: z
        .object({
          comment: z.string().default(''),
          sticky: z.boolean().default(true),
          notify: z.boolean().default(true),
          persistent: z.boolean().default(false),
        })
        .prefault({}),
      downtime: z
        .object({
          comment: z.string().default(''),
          durationMinutes: z.number().int().min(1).max(525600).default(120),
          fixed: z.boolean().default(true),
        })
        .prefault({}),
    })
    .prefault({}),
  servers: z.array(serverSchema).default([]),
  filters: filterSchema,
  actions: z.array(actionSchema).default([]),
});

export function defaultConfig(): AppConfig {
  return configSchema.parse({}) as AppConfig;
}

function formatIssues(err: z.ZodError): string {
  return err.issues
    .map((i) => {
      const path = i.path.join('.');
      return path ? `${path}: ${i.message}` : i.message;
    })
    .join('; ');
}

/**
 * Validate an unknown value as a config, filling in defaults for missing
 * fields. Throws CONFIG_INVALID with every problem listed.
 */
export function parseConfig(input: unknown): AppConfig {
  const result = configSchema.safeParse(input);
  if (!result.success) {
    throw new VigilError('CONFIG_INVALID', `Configuration is invalid: ${formatIssues(result.error)}`);
  }
  const cfg = result.data as AppConfig;
  const errors: string[] = [...validateFilters(cfg.filters), ...cfg.actions.flatMap(validateAction)];
  const ids = new Set<string>();
  for (const s of cfg.servers) {
    if (ids.has(s.id)) errors.push(`Duplicate server id "${s.id}"`);
    ids.add(s.id);
  }
  if (errors.length) throw new VigilError('CONFIG_INVALID', `Configuration is invalid: ${errors.join('; ')}`);
  return cfg;
}

export function parseServer(input: unknown): ServerConfig {
  const r = serverSchema.safeParse(input);
  if (!r.success) throw new VigilError('CONFIG_INVALID', formatIssues(r.error));
  return r.data as ServerConfig;
}

export function parseAction(input: unknown): CustomAction {
  const r = actionSchema.safeParse(input);
  if (!r.success) throw new VigilError('CONFIG_INVALID', formatIssues(r.error));
  const errors = validateAction(r.data as CustomAction);
  if (errors.length) throw new VigilError('CONFIG_INVALID', errors.join('; '));
  return r.data as CustomAction;
}
