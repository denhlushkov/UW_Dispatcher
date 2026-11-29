import type { ChannelsService, MonitorsService, UsersService } from '../modules/catalog/index.js';
import type { IncidentsService } from '../modules/incident-engine/index.js';
import type { DeliveriesService } from '../modules/notifications/index.js';
import type { ChecksService } from '../modules/probes/index.js';

/** Everything routes may call. Built by the composition root; routes never construct services. */
export interface ApiServices {
  users: UsersService;
  monitors: MonitorsService;
  channels: ChannelsService;
  checks: ChecksService;
  incidents: IncidentsService;
  deliveries: DeliveriesService;
}
