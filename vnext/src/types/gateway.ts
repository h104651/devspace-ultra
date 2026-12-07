import { DurableTask } from './task';

export interface AgentRegisterMessage {
  type: 'AGENT_REGISTER';
  messageId: string;
  timestamp: number;
  deviceId: string;
  name: string;
  platform: 'windows' | 'linux' | 'darwin';
  capabilities: string[];
  token: string;
  supportsAttemptFencing?: boolean;
  supportsExecutionCancellation?: boolean;
  supportsArtifactTransfer?: boolean;
  supportsGitWrite?: boolean;
  executionPolicyRevision?: string;
  reconnectProof?: string;
  reconnectSequence?: number;
  recoveryTicket?: string;
  recoveryEpoch?: number;
  recoveryNonce?: string;
  previousInstanceId?: string;
  newInstanceId?: string;
  previousBootFingerprint?: string;
  currentBootFingerprint?: string;
}

export interface AgentRegisteredMessage {
  type: 'AGENT_REGISTERED';
  messageId: string;
  timestamp: number;
  deviceId: string;
  sessionId?: string;
  supportsArtifactTransfer?: boolean;
  supportsGitWrite?: boolean;
  recoveryCommitRequired?: boolean;
  recoveryEpoch?: number;
}

export interface AgentRecoveryCommitAckMessage {
  type: 'AGENT_RECOVERY_COMMIT_ACK';
  messageId: string;
  timestamp: number;
  deviceId: string;
  sessionId?: string;
  recoveryEpoch: number;
}

export interface AgentRecoveryCommittedMessage {
  type: 'AGENT_RECOVERY_COMMITTED';
  messageId: string;
  timestamp: number;
  deviceId: string;
  sessionId: string;
  recoveryEpoch: number;
}

export interface AgentHeartbeatMessage {
  type: 'AGENT_HEARTBEAT';
  messageId: string;
  timestamp: number;
  deviceId: string;
  activeTaskIds: string[];
  activeTaskAttempts?: Array<{ taskId: string; attemptId: string }>;
}

export interface ExecutionCancellationRequest {
  taskId: string;
  attemptId: string;
  requestId: string;
}

export interface AgentHeartbeatAckMessage {
  type: 'AGENT_HEARTBEAT_ACK';
  messageId: string;
  timestamp: number;
  cancellations?: ExecutionCancellationRequest[];
}

export interface TaskClaimPollMessage {
  type: 'TASK_CLAIM_POLL';
  messageId: string;
  timestamp: number;
  deviceId: string;
  supportedCapabilities: string[];
  executionPolicyRevision?: string;
  maxTasks?: number;
}

export interface TaskAssignedMessage {
  type: 'TASK_ASSIGNED';
  messageId: string;
  timestamp: number;
  task: DurableTask;
}

export interface TaskAckMessage {
  type: 'TASK_ACK';
  messageId: string;
  timestamp: number;
  taskId: string;
  deviceId: string;
  attemptId?: string;
}

export interface TaskProgressMessage {
  type: 'TASK_PROGRESS';
  messageId: string;
  timestamp: number;
  taskId: string;
  deviceId: string;
  attemptId?: string;
  stage: string;
  percent?: number;
}

export interface TaskLogAppendMessage {
  type: 'TASK_LOG_APPEND';
  messageId: string;
  timestamp: number;
  taskId: string;
  deviceId: string;
  attemptId?: string;
  lines: string[];
}

export interface TaskCompleteMessage {
  type: 'TASK_COMPLETE';
  messageId: string;
  timestamp: number;
  taskId: string;
  deviceId: string;
  attemptId?: string;
  result: any;
}

export interface TaskFailMessage {
  type: 'TASK_FAIL';
  messageId: string;
  timestamp: number;
  taskId: string;
  deviceId: string;
  attemptId?: string;
  error: {
    code: string;
    message: string;
    details?: any;
  };
  retryable?: boolean;
}

export interface TaskCancelConfirmedMessage extends ExecutionCancellationRequest {
  type: 'TASK_CANCEL_CONFIRMED';
  messageId: string;
  timestamp: number;
  deviceId: string;
}

export interface GenericErrorMessage {
  type: 'ERROR';
  messageId: string;
  timestamp: number;
  error: string;
}

export type ArtifactTransferRequest =
  | { type: 'ARTIFACT_BEGIN'; messageId: string; taskId: string; attemptId: string; batchId: string; files: { name: string; sizeBytes: number; sha256: string }[] }
  | { type: 'ARTIFACT_CHUNK'; messageId: string; taskId: string; attemptId: string; key: string; fileIndex: number; chunkIndex: number; data: string }
  | { type: 'ARTIFACT_FINISH'; messageId: string; taskId: string; attemptId: string; key: string };

export interface ArtifactTransferAck {
  type: 'ARTIFACT_ACK';
  messageId: string;
  taskId: string;
  attemptId: string;
  ok: boolean;
  key?: string;
  artifactIds?: string[];
  error?: string;
  cleanupPending?: boolean;
}

export interface GitWriteCompleteMessage {
  type: 'GIT_WRITE_COMPLETE'; messageId: string; taskId: string; attemptId: string; result: any;
}
export interface GitWriteAckMessage {
  type: 'GIT_WRITE_ACK'; messageId: string; taskId: string; attemptId: string; ok: boolean;
}

export type GatewayMessage =
  | GitWriteCompleteMessage
  | GitWriteAckMessage
  | ArtifactTransferRequest
  | ArtifactTransferAck
  | AgentRegisterMessage
  | AgentRegisteredMessage
  | AgentRecoveryCommitAckMessage
  | AgentRecoveryCommittedMessage
  | AgentHeartbeatMessage
  | AgentHeartbeatAckMessage
  | TaskClaimPollMessage
  | TaskAssignedMessage
  | TaskAckMessage
  | TaskProgressMessage
  | TaskLogAppendMessage
  | TaskCompleteMessage
  | TaskFailMessage
  | TaskCancelConfirmedMessage
  | GenericErrorMessage;
