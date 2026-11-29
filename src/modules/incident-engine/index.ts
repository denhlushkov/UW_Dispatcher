/**
 * incident-engine — consumes CheckResult, runs the OK -> DEGRADED -> DOWN state machine,
 * opens/escalates/resolves incidents and records IncidentEvent facts (outbox).
 */
export type {
  HealthState,
  Incident,
  IncidentEvent,
  IncidentEventId,
  IncidentEventKind,
  IncidentId,
  IncidentStatus,
  MonitorHealth,
  MonitorHealthRecord,
} from './domain/health-state.js';
export {
  HEALTH_STATES,
  INCIDENT_EVENT_KINDS,
  INCIDENT_STATUSES,
  INITIAL_HEALTH,
} from './domain/health-state.js';
export { evaluate, type Evaluation, type IncidentEffect } from './domain/state-machine.js';
export type {
  AppliedCheck,
  Decide,
  IncidentsRepository,
  MonitorAccess,
  PendingEvent,
} from './ports.js';
export { IncidentsService, type IncidentDetails } from './incidents.service.js';
export { createMemoryIncidents } from './memory.js';
export { createPgIncidents } from './incidents.repository.js';
