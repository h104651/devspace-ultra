import { DurableTask, TaskStatus } from '../types/task';
import { ClientRecord, DeviceRecord } from '../types/auth';
import { ArtifactMetadata } from '../types/artifacts';
import { AuditEvent } from '../types/audit';

// Inventory excludes payload, result, logs, artifacts and client-supplied metadata.
export type TaskInventorySource = Pick<DurableTask, 'taskId' | 'backend' | 'capability' | 'status' |
  'targetDeviceId' | 'lease' | 'attempts' | 'createdAt' | 'updatedAt' | 'startedAt' | 'completedAt'>;

export type DeviceLifecycleState = 'ACTIVE' | 'DRAINING' | 'DRAINED';

export interface DeviceAdmissionState {
  deviceId: string;
  closed: boolean;
  revision: string;
  generation: number;
  updatedAt: number;
}

export interface IStorageAdapter {
  getDeviceAdmissionSync?(deviceId: string): DeviceAdmissionState | undefined;
  saveDeviceAdmissionSync?(state: DeviceAdmissionState): void;
  // Tasks
  getTask(taskId: string): Promise<DurableTask | undefined>;
  getTaskSync?(taskId: string): DurableTask | undefined;
  saveTask(task: DurableTask): Promise<void>;
  /** Synchronous durable write; must throw on failure. Required for local dispatch. */
  saveTaskSync?(task: DurableTask): void;
  listTasks(filter?: { status?: TaskStatus; backend?: string; capability?: string; limit?: number; offset?: number }): Promise<DurableTask[]>;
  deleteTask(taskId: string): Promise<boolean>;
  /** Single bounded durable snapshot of active work and local stale records. */
  readTaskInventorySync?(limit: number): TaskInventorySource[];

  // Idempotency
  getIdempotency(key: string): Promise<DurableTask | undefined>;
  setIdempotency(key: string, task: DurableTask, ttlMs?: number): Promise<void>;

  // Auth / Registry
  getClient(clientId: string): Promise<ClientRecord | undefined>;
  saveClient(client: ClientRecord): Promise<void>;
  listClients(): Promise<ClientRecord[]>;

  getDevice(deviceId: string): Promise<DeviceRecord | undefined>;
  saveDevice(device: DeviceRecord): Promise<void>;
  listDevices(): Promise<DeviceRecord[]>;

  isTokenRevoked(tokenId: string): Promise<boolean>;
  revokeToken(tokenId: string): Promise<void>;

  // Artifacts
  saveArtifactMetadata(meta: ArtifactMetadata): Promise<void>;
  /** Strict atomic insert: no partial batch and no replacing existing IDs. */
  saveArtifactBatchSync?(metadata: ArtifactMetadata[]): void;
  getArtifactMetadata(id: string): Promise<ArtifactMetadata | undefined>;
  getArtifactMetadataSync?(id: string): ArtifactMetadata | undefined;
  listTaskArtifacts(taskId: string): Promise<ArtifactMetadata[]>;
  listTaskArtifactsSync?(taskId: string): ArtifactMetadata[];
  listArtifacts(): Promise<ArtifactMetadata[]>;

  // Audit
  appendAuditLog(event: AuditEvent): Promise<void>;
  getRecentAuditLogs(limit?: number): Promise<AuditEvent[]>;
}
