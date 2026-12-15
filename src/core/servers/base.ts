import type { AcknowledgeRequest, DowntimeRequest, Problem, ServerConfig } from '../../shared/types';
import { HttpClient } from '../http';

export type AckOptions = Omit<AcknowledgeRequest, 'problemId'> & { author: string };
export type DowntimeOptions = Omit<DowntimeRequest, 'problemId'> & { author: string };

/** A monitoring backend. Implementations must throw VigilError on failure. */
export interface MonitorServer {
  readonly config: ServerConfig;
  fetchProblems(): Promise<Problem[]>;
  acknowledge(problem: Problem, opts: AckOptions): Promise<void>;
  scheduleDowntime(problem: Problem, opts: DowntimeOptions): Promise<void>;
  recheck(problem: Problem): Promise<void>;
  destroy(): void;
}

export abstract class BaseServer implements MonitorServer {
  protected readonly http: HttpClient;

  constructor(readonly config: ServerConfig) {
    this.http = new HttpClient(config);
  }

  abstract fetchProblems(): Promise<Problem[]>;
  abstract acknowledge(problem: Problem, opts: AckOptions): Promise<void>;
  abstract scheduleDowntime(problem: Problem, opts: DowntimeOptions): Promise<void>;
  abstract recheck(problem: Problem): Promise<void>;

  destroy(): void {
    this.http.destroy();
  }

  protected problemId(host: string, service?: string): string {
    return `${this.config.id}|${host}|${service ?? ''}`;
  }
}

export function nowMs(): number {
  return Date.now();
}
