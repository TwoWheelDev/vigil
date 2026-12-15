/**
 * Types shared between the main process, the core library and the renderer.
 * This file must not import anything from Node or Electron.
 */

export type ServerType = 'icinga1' | 'icinga2' | 'icingaweb2';

/** Which IcingaWeb2 module provides monitoring data. */
export type IcingaWebBackend = 'icingadb' | 'monitoring';

export type HostState = 'UP' | 'DOWN' | 'UNREACHABLE' | 'PENDING';
export type ServiceState = 'OK' | 'WARNING' | 'CRITICAL' | 'UNKNOWN' | 'PENDING';
export type ProblemState = HostState | ServiceState;
export type StateType = 'HARD' | 'SOFT';

/** One problem (a host or a service) as reported by a monitoring server. */
export interface Problem {
  /** Stable id: `${serverId}|${host}|${service ?? ''}` */
  id: string;
  serverId: string;
  serverName: string;
  kind: 'host' | 'service';
  host: string;
  hostDisplayName: string;
  /** Present only for services. */
  service?: string;
  serviceDisplayName?: string;
  state: ProblemState;
  /** State of the parent host (services only). */
  hostState?: HostState;
  /** Parent host is acknowledged (services only). */
  hostAcknowledged?: boolean;
  /** Parent host is in downtime (services only). */
  hostInDowntime?: boolean;
  stateType: StateType;
  /** e.g. "3/3" */
  attempt: string;
  /** Plugin output. */
  output: string;
  /** Epoch ms of the last check, if known. */
  lastCheck?: number;
  /** Epoch ms of the last state change, if known. */
  lastStateChange?: number;
  /** How long the object has been in this state, in seconds. */
  durationSeconds: number;
  acknowledged: boolean;
  inDowntime: boolean;
  flapping: boolean;
  notificationsEnabled: boolean;
  activeChecksEnabled: boolean;
  passiveChecksEnabled: boolean;
  /** Host groups and service groups, where the backend provides them. */
  groups?: string[];
}

export interface ProxyConfig {
  enabled: boolean;
  /** Proxy host name or IP. */
  host: string;
  port: number;
  username?: string;
  password?: string;
  /** When true, DNS for the target is resolved by the proxy (socks5h). Default true. */
  remoteDns?: boolean;
}

export interface ServerConfig {
  id: string;
  name: string;
  type: ServerType;
  enabled: boolean;
  /**
   * Icinga 1: base URL of the classic CGI, e.g. https://mon.example.com/icinga/cgi-bin
   * Icinga 2: base URL of the REST API, e.g. https://mon.example.com:5665
   * IcingaWeb2: base URL of the web UI, e.g. https://mon.example.com/icingaweb2
   */
  url: string;
  username: string;
  password: string;
  /** Skip TLS certificate validation (self-signed certs). */
  insecureTls: boolean;
  /** PEM CA bundle to trust in addition to system CAs. */
  caCert?: string;
  timeoutMs: number;
  proxy: ProxyConfig;
  /** Optional URL used to open the web UI for a host/service. */
  webUiUrl?: string;
  /**
   * Icinga 1 only: the date_format set in icinga.cfg, used when sending
   * downtimes. Default 'us'.
   */
  dateFormat?: Icinga1DateFormat;
  /** IcingaWeb2 only: Icinga DB Web (default) or the legacy monitoring module. */
  icingaWebBackend?: IcingaWebBackend;
}

export type Icinga1DateFormat = 'us' | 'euro' | 'iso8601' | 'strict-iso8601';

/**
 * Nagstamon-style filters. Every "hide*" flag hides matching problems when
 * true. Regex filters hide matches, or with `reverse` hide everything that
 * does not match.
 */
export interface FilterConfig {
  // Hosts by state
  hideDownHosts: boolean;
  hideUnreachableHosts: boolean;
  hidePendingHosts: boolean;
  hideFlappingHosts: boolean;
  // Services by state
  hideCriticalServices: boolean;
  hideWarningServices: boolean;
  hideUnknownServices: boolean;
  hidePendingServices: boolean;
  hideFlappingServices: boolean;
  // Hosts and services
  hideAcknowledged: boolean;
  hideNotificationsDisabled: boolean;
  /** Active checks disabled (passive only). */
  hideChecksDisabled: boolean;
  /** Scheduled downtime / maintenance. */
  hideDowntime: boolean;
  // Services depending on their host
  hideServicesOnAcknowledgedHosts: boolean;
  hideServicesOnDownHosts: boolean;
  hideServicesOnUnreachableHosts: boolean;
  hideServicesOnDowntimeHosts: boolean;
  // Soft states
  hideSoftStateHosts: boolean;
  hideSoftStateServices: boolean;

  /** Hide problems younger than this many seconds (0 = off). */
  minDurationSeconds: number;

  regex: {
    host: RegexFilter;
    service: RegexFilter;
    statusInformation: RegexFilter;
    /** Matched against a duration string like "0d 2h 5m 3s". */
    duration: RegexFilter;
    /** Matched against the attempt string like "3/3". */
    attempt: RegexFilter;
    /** Matched against each host/service group name. */
    groups: RegexFilter;
  };
}

export interface RegexFilter {
  enabled: boolean;
  pattern: string;
  /** When true the filter shows only matches instead of hiding them. */
  reverse: boolean;
}

export type ActionTarget = 'host' | 'service' | 'both';

export interface CustomAction {
  id: string;
  name: string;
  enabled: boolean;
  /** 'command' runs a program; 'url' opens a URL in the default browser. */
  type: 'command' | 'url';
  /** Program path (command) or URL template (url). */
  command: string;
  /** Arguments, each one a template. Passed without a shell. */
  args: string[];
  target: ActionTarget;
  /** Only offer the action for servers with these ids (empty = all). */
  serverIds: string[];
  /** Only offer the action when host / service match these regexes (empty = all). */
  hostPattern?: string;
  servicePattern?: string;
  timeoutMs: number;
}

export interface AppSettings {
  pollIntervalSeconds: number;
  notifyOnNewProblems: boolean;
  playSound: boolean;
  startMinimized: boolean;
  /** Colour theme: follow the OS, or force light/dark. */
  theme: 'system' | 'light' | 'dark';
  /** Interface size in percent (zoom), for high-DPI screens. */
  uiScale: number;
  /** Pre-filled values for the Acknowledge dialog. */
  acknowledge: {
    comment: string;
    sticky: boolean;
    notify: boolean;
    persistent: boolean;
  };
  /** Pre-filled values for the Schedule downtime dialog. */
  downtime: {
    comment: string;
    durationMinutes: number;
    fixed: boolean;
  };
}

export interface AppConfig {
  version: 1;
  settings: AppSettings;
  servers: ServerConfig[];
  filters: FilterConfig;
  actions: CustomAction[];
}

export type ServerHealth = 'ok' | 'error' | 'disabled' | 'pending';

export interface ServerStatus {
  serverId: string;
  serverName: string;
  health: ServerHealth;
  /** Human readable error (when health === 'error'). */
  error?: string;
  /** Machine-readable error code. */
  errorCode?: string;
  lastSuccess?: number;
  lastAttempt?: number;
  /** Seconds until the next poll attempt. */
  nextPollInSeconds?: number;
  problemCount: number;
}

export interface Snapshot {
  takenAt: number;
  problems: Problem[];
  servers: ServerStatus[];
  counts: Record<ProblemState, number>;
}

export interface ActionResult {
  ok: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  error?: string;
}

/** Built-in monitoring commands. */
export interface AcknowledgeRequest {
  problemId: string;
  comment: string;
  sticky: boolean;
  notify: boolean;
  persistent: boolean;
}

export interface DowntimeRequest {
  problemId: string;
  comment: string;
  /** Epoch ms */
  start: number;
  /** Epoch ms */
  end: number;
  fixed: boolean;
  /** Seconds; only used when fixed=false. */
  durationSeconds?: number;
}
