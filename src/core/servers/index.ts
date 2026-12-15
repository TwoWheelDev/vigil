import type { ServerConfig } from '../../shared/types';
import { VigilError } from '../errors';
import type { MonitorServer } from './base';
import { Icinga1Server } from './icinga1';
import { Icinga2Server } from './icinga2';
import { IcingaWeb2Server } from './icingaweb2';

export type { MonitorServer, AckOptions, DowntimeOptions } from './base';
export { Icinga1Server } from './icinga1';
export { Icinga2Server } from './icinga2';
export { IcingaWeb2Server } from './icingaweb2';

export function createServer(config: ServerConfig): MonitorServer {
  switch (config.type) {
    case 'icinga1':
      return new Icinga1Server(config);
    case 'icinga2':
      return new Icinga2Server(config);
    case 'icingaweb2':
      return new IcingaWeb2Server(config);
    default:
      throw new VigilError('UNSUPPORTED', `Unsupported server type "${(config as { type: string }).type}"`);
  }
}
