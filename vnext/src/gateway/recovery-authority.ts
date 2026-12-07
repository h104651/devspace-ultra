import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DurableTask } from '../types/task';
import { isSideEffectCapability } from '../local-agent/capabilities';

export const RECOVERY_TICKET_TTL_MS = 30_000;
export const RECOVERY_RESERVATION_BASE_FENCE_MS = 90_000;
export const MAX_RECOVERY_COOLDOWN_MS = 300_000;
export const RECOVERY_COMMIT_FENCE_MS = 60_000;
export const MAX_RECOVERY_TICKET_RENEWALS = 3;

const UNCERTAIN_MUTATION_ERROR_CODES = new Set<string>([
  'MUTATION_UNCERTAIN_ON_STALE',
  'SESSION_SUPERSEDED_MUTATION_UNCERTAIN',
  'LOCAL_TASK_PERSISTENCE_UNAVAILABLE',
  'TASK_LEASE_EXPIRED'
]);

const ACTIVE_ATTEMPT_STATUSES = new Set(['claimed', 'acknowledged', 'running']);

export type DeviceRecoveryReservationStatus = 'reserved' | 'consumed_pending_commit' | 'committed';

export interface DeviceRecoveryReservation {
  deviceId: string;
  recoveryEpoch: number;
  ticketHash: string;
  nonce: string;
  tokenId: string;
  tokenHash: string;
  previousInstanceId: string;
  newInstanceId: string;
  previousBootFingerprint: string;
  currentBootFingerprint: string;
  issuedAt: number;
  /** Strict short-lived registration ticket expiry (30s). */
  expiresAt: number;
  /** Bounded fence expiry covering optional persisted session cooldown (30s..330s). */
  fenceExpiresAt: number;
  renewalCount: number;
  status: DeviceRecoveryReservationStatus;
  consumedAt?: number;
  consumedBySessionId?: string;
  commitFenceExpiresAt?: number;
  committedAt?: number;
}

export interface RecoveryPreflightBody {
  deviceId?: unknown;
  previousInstanceId?: unknown;
  newInstanceId?: unknown;
  previousBootFingerprint?: unknown;
  currentBootFingerprint?: unknown;
  nonce?: unknown;
  phase?: unknown;
  recoveryEpoch?: unknown;
  cooldownDelayMs?: unknown;
  supersedeInterruptedRecovery?: {
    interruptedInstanceId?: unknown;
    recoveryEpoch?: unknown;
    recoveryNonce?: unknown;
  };
}

export interface RecoveryTicketClaim {
  recoveryTicket: string;
  recoveryEpoch: number;
  recoveryNonce: string;
  previousInstanceId: string;
  newInstanceId: string;
  previousBootFingerprint: string;
  currentBootFingerprint: string;
}

export interface DeviceRecoveryEligibilityResult {
  eligible: boolean;
  reason?: string;
  blockingTaskIds: string[];
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function timingSafeEqualHex(aHex: string, bHex: string): boolean {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') return false;
  if (aHex.length !== bHex.length || !/^[a-f0-9]+$/i.test(aHex) || !/^[a-f0-9]+$/i.test(bHex)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(aHex.toLowerCase(), 'hex'), Buffer.from(bHex.toLowerCase(), 'hex'));
}

export function isValidHex32(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

export function isValidHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function isValidNonce(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{16,64}$/.test(value);
}

export function getReservationFenceExpiry(reservation: DeviceRecoveryReservation): number {
  if (typeof reservation.fenceExpiresAt === 'number' && Number.isFinite(reservation.fenceExpiresAt)) {
    return Math.max(reservation.expiresAt, reservation.fenceExpiresAt);
  }
  return reservation.expiresAt;
}

export function getCommitFenceExpiry(reservation: DeviceRecoveryReservation): number {
  if (typeof reservation.commitFenceExpiresAt === 'number' && Number.isFinite(reservation.commitFenceExpiresAt)) {
    return reservation.commitFenceExpiresAt;
  }
  return (reservation.consumedAt || reservation.issuedAt) + RECOVERY_COMMIT_FENCE_MS;
}

export function isReservationBlockingCompetingAccess(
  reservation: DeviceRecoveryReservation | undefined,
  now = Date.now(),
  activeSessionId?: string
): { blocked: boolean; reason?: string } {
  if (!reservation) return { blocked: false };
  if (reservation.status === 'reserved') {
    if (now <= getReservationFenceExpiry(reservation)) {
      return { blocked: true, reason: 'RECOVERY_FENCED: Active recovery reservation in progress' };
    }
    return { blocked: false };
  }
  if (reservation.status === 'consumed_pending_commit') {
    if (activeSessionId && reservation.consumedBySessionId === activeSessionId) {
      return { blocked: false };
    }
    const commitFenceUntil = getCommitFenceExpiry(reservation);
    if (now <= commitFenceUntil) {
      return { blocked: true, reason: 'RECOVERY_FENCED: Recovery journal commit pending' };
    }
  }
  return { blocked: false };
}

export function taskBelongsToDevice(task: DurableTask, deviceId: string): boolean {
  if (task.backend !== 'local') return false;
  if (task.targetDeviceId === deviceId) return true;
  if (task.lease?.claimedBy === deviceId) return true;
  return Array.isArray(task.attempts) && task.attempts.some(a => a.claimedBy === deviceId);
}

export function isActiveLocalTaskForDevice(task: DurableTask, deviceId: string): boolean {
  if (!taskBelongsToDevice(task, deviceId)) return false;
  if (['claimed', 'acknowledged', 'running', 'retrying'].includes(task.status)) return true;
  return Array.isArray(task.attempts) && task.attempts.some(a => a.claimedBy === deviceId && ACTIVE_ATTEMPT_STATUSES.has(a.status));
}

export function isTaskOperatorReconciledForDevice(task: DurableTask, deviceId: string): boolean {
  const reconciledAt = task.metadata?.operatorReconciledAt;
  if (typeof reconciledAt !== 'number' || !Number.isFinite(reconciledAt) || reconciledAt <= 0) {
    return false;
  }
  const deviceAttempts = (task.attempts || []).filter(a => a.claimedBy === deviceId);
  const uncertainAttempts = deviceAttempts.filter(a =>
    a.status === 'interrupted' ||
    ACTIVE_ATTEMPT_STATUSES.has(a.status) ||
    (a.errorCode && UNCERTAIN_MUTATION_ERROR_CODES.has(a.errorCode)) ||
    (task.status === 'cancelled' && (a.status === 'cancelled' || a.startedAt !== undefined || a.acknowledgedAt !== undefined))
  );
  if (uncertainAttempts.length === 0) {
    return true;
  }
  const latestUncertain = uncertainAttempts[uncertainAttempts.length - 1];
  return task.metadata?.operatorReconciledAttemptId === latestUncertain.id;
}

export function isUncertainMutationTaskForDevice(task: DurableTask, deviceId: string): boolean {
  if (!taskBelongsToDevice(task, deviceId)) return false;
  if (!isSideEffectCapability(task.capability)) return false;
  if (isTaskOperatorReconciledForDevice(task, deviceId)) return false;

  if (task.status === 'stale') {
    return true;
  }

  const deviceAttempts = (task.attempts || []).filter(a => a.claimedBy === deviceId);

  if (task.status === 'failed') {
    if (task.error?.code && UNCERTAIN_MUTATION_ERROR_CODES.has(task.error.code)) return true;
    return deviceAttempts.some(a =>
      a.status === 'interrupted' ||
      ACTIVE_ATTEMPT_STATUSES.has(a.status) ||
      (a.errorCode !== undefined && UNCERTAIN_MUTATION_ERROR_CODES.has(a.errorCode))
    );
  }

  if (task.status === 'cancelled') {
    // Only uncertain if dispatch/execution evidence exists (activeAttemptId, startedAt, or device attempt records).
    // Tasks cancelled while queued with empty attemptsJson and no startedAt (such as WS2 historical task) are NOT uncertain mutations.
    if (task.startedAt !== undefined || task.activeAttemptId !== undefined) return true;
    return deviceAttempts.some(a =>
      a.status === 'interrupted' ||
      a.status === 'cancelled' ||
      ACTIVE_ATTEMPT_STATUSES.has(a.status) ||
      a.startedAt !== undefined ||
      a.acknowledgedAt !== undefined
    );
  }

  return false;
}

export function evaluateDeviceRecoveryEligibility(
  tasks: Iterable<DurableTask>,
  deviceId: string
): DeviceRecoveryEligibilityResult {
  const activeBlocking: string[] = [];
  const uncertainBlocking: string[] = [];

  for (const task of tasks) {
    if (!task || task.backend !== 'local') continue;
    if (isActiveLocalTaskForDevice(task, deviceId)) {
      activeBlocking.push(task.taskId);
      continue;
    }
    if (isUncertainMutationTaskForDevice(task, deviceId)) {
      uncertainBlocking.push(task.taskId);
    }
  }

  if (activeBlocking.length > 0) {
    return {
      eligible: false,
      reason: 'INFLIGHT_TASK_ACTIVE',
      blockingTaskIds: activeBlocking
    };
  }
  if (uncertainBlocking.length > 0) {
    return {
      eligible: false,
      reason: 'UNRESOLVED_MUTATION_AUDIT_REQUIRED',
      blockingTaskIds: uncertainBlocking
    };
  }

  return { eligible: true, blockingTaskIds: [] };
}

export interface ParsedRecoveryPreflightRequest {
  ok: boolean;
  status?: number;
  error?: string;
  phase?: 'preflight' | 'renew';
  previousInstanceId?: string;
  newInstanceId?: string;
  previousBootFingerprint?: string;
  currentBootFingerprint?: string;
  nonce?: string;
  recoveryEpoch?: number;
  cooldownDelayMs?: number;
  supersedeInterruptedRecovery?: {
    interruptedInstanceId: string;
    recoveryEpoch: number;
    recoveryNonce: string;
  };
}

export function parseRecoveryPreflightRequest(body: RecoveryPreflightBody, authoritativeDeviceId: string): ParsedRecoveryPreflightRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'INVALID_RECOVERY_PREFLIGHT_BODY' };
  }
  if (typeof body.deviceId !== 'string' || body.deviceId !== authoritativeDeviceId) {
    return { ok: false, status: 403, error: 'AUTH_FORBIDDEN: deviceId must match authenticated device token subject' };
  }
  if (!isValidHex32(body.previousInstanceId) || !isValidHex32(body.newInstanceId)) {
    return { ok: false, status: 400, error: 'INVALID_INSTANCE_ID' };
  }
  if (body.previousInstanceId === body.newInstanceId) {
    return { ok: false, status: 400, error: 'INSTANCE_ID_UNCHANGED' };
  }
  if (!isValidHex64(body.previousBootFingerprint) || !isValidHex64(body.currentBootFingerprint)) {
    return { ok: false, status: 400, error: 'INVALID_BOOT_FINGERPRINT' };
  }
  if (body.previousBootFingerprint === body.currentBootFingerprint) {
    return { ok: false, status: 409, error: 'SAME_BOOT_FINGERPRINT_REJECTED' };
  }
  if (!isValidNonce(body.nonce)) {
    return { ok: false, status: 400, error: 'INVALID_RECOVERY_NONCE' };
  }

  const phase = body.phase === undefined ? 'preflight' : body.phase;
  if (phase !== 'preflight' && phase !== 'renew') {
    return { ok: false, status: 400, error: 'INVALID_RECOVERY_PHASE' };
  }

  let recoveryEpoch: number | undefined;
  if (phase === 'renew') {
    if (!Number.isSafeInteger(body.recoveryEpoch) || (body.recoveryEpoch as number) < 1) {
      return { ok: false, status: 400, error: 'INVALID_RECOVERY_EPOCH' };
    }
    recoveryEpoch = body.recoveryEpoch as number;
  }

  let cooldownDelayMs = 0;
  if (body.cooldownDelayMs !== undefined) {
    if (typeof body.cooldownDelayMs !== 'number' || !Number.isFinite(body.cooldownDelayMs) ||
        body.cooldownDelayMs < 0 || body.cooldownDelayMs > MAX_RECOVERY_COOLDOWN_MS) {
      return { ok: false, status: 400, error: 'INVALID_RECOVERY_COOLDOWN_DELAY' };
    }
    cooldownDelayMs = Math.ceil(body.cooldownDelayMs);
  }

  let supersede: { interruptedInstanceId: string; recoveryEpoch: number; recoveryNonce: string } | undefined;
  if (body.supersedeInterruptedRecovery !== undefined) {
    const s = body.supersedeInterruptedRecovery;
    if (!s || typeof s !== 'object' ||
        !isValidHex32(s.interruptedInstanceId) ||
        !Number.isSafeInteger(s.recoveryEpoch) || (s.recoveryEpoch as number) < 1 ||
        !isValidNonce(s.recoveryNonce)) {
      return { ok: false, status: 400, error: 'INVALID_SUPERSEDE_RECOVERY_CLAIM' };
    }
    supersede = {
      interruptedInstanceId: s.interruptedInstanceId,
      recoveryEpoch: s.recoveryEpoch as number,
      recoveryNonce: s.recoveryNonce
    };
  }

  return {
    ok: true,
    phase,
    previousInstanceId: body.previousInstanceId,
    newInstanceId: body.newInstanceId,
    previousBootFingerprint: body.previousBootFingerprint,
    currentBootFingerprint: body.currentBootFingerprint,
    nonce: body.nonce,
    recoveryEpoch,
    cooldownDelayMs,
    supersedeInterruptedRecovery: supersede
  };
}

export interface ExtractedRecoveryClaim {
  present: boolean;
  valid?: boolean;
  reason?: string;
  claim?: RecoveryTicketClaim;
}

export function extractRecoveryTicketClaim(msg: any): ExtractedRecoveryClaim {
  if (!msg || typeof msg !== 'object') return { present: false };
  const hasAny =
    msg.recoveryTicket !== undefined ||
    msg.recoveryEpoch !== undefined ||
    msg.recoveryNonce !== undefined ||
    msg.previousInstanceId !== undefined ||
    msg.newInstanceId !== undefined ||
    msg.previousBootFingerprint !== undefined ||
    msg.currentBootFingerprint !== undefined;

  if (!hasAny) return { present: false };

  if (typeof msg.recoveryTicket !== 'string' || msg.recoveryTicket.length < 32 || msg.recoveryTicket.length > 128) {
    return { present: true, valid: false, reason: 'RECOVERY_TICKET_MALFORMED' };
  }
  if (!Number.isSafeInteger(msg.recoveryEpoch) || msg.recoveryEpoch < 1) {
    return { present: true, valid: false, reason: 'RECOVERY_EPOCH_INVALID' };
  }
  if (!isValidNonce(msg.recoveryNonce)) {
    return { present: true, valid: false, reason: 'RECOVERY_NONCE_INVALID' };
  }
  if (!isValidHex32(msg.previousInstanceId) || !isValidHex32(msg.newInstanceId) || msg.previousInstanceId === msg.newInstanceId) {
    return { present: true, valid: false, reason: 'RECOVERY_INSTANCE_MISMATCH' };
  }
  if (!isValidHex64(msg.previousBootFingerprint) || !isValidHex64(msg.currentBootFingerprint) || msg.previousBootFingerprint === msg.currentBootFingerprint) {
    return { present: true, valid: false, reason: 'RECOVERY_BOOT_FINGERPRINT_INVALID' };
  }

  return {
    present: true,
    valid: true,
    claim: {
      recoveryTicket: msg.recoveryTicket,
      recoveryEpoch: msg.recoveryEpoch,
      recoveryNonce: msg.recoveryNonce,
      previousInstanceId: msg.previousInstanceId,
      newInstanceId: msg.newInstanceId,
      previousBootFingerprint: msg.previousBootFingerprint,
      currentBootFingerprint: msg.currentBootFingerprint
    }
  };
}

export interface ReservationValidationResult {
  valid: boolean;
  reason?: string;
}

export function validateReservationForRegistration(
  reservation: DeviceRecoveryReservation | undefined,
  claim: RecoveryTicketClaim,
  deviceId: string,
  tokenId: string,
  rawToken: string,
  now = Date.now()
): ReservationValidationResult {
  if (!reservation || reservation.deviceId !== deviceId) {
    return { valid: false, reason: 'RECOVERY_RESERVATION_MISSING' };
  }
  if (reservation.status === 'consumed_pending_commit' || reservation.status === 'committed') {
    return { valid: false, reason: 'RECOVERY_TICKET_REPLAYED' };
  }
  if (reservation.status !== 'reserved') {
    return { valid: false, reason: 'RECOVERY_RESERVATION_INVALID' };
  }
  if (now > reservation.expiresAt) {
    return { valid: false, reason: 'RECOVERY_TICKET_EXPIRED' };
  }
  if (reservation.recoveryEpoch !== claim.recoveryEpoch) {
    return { valid: false, reason: 'RECOVERY_EPOCH_MISMATCH' };
  }
  if (reservation.nonce !== claim.recoveryNonce) {
    return { valid: false, reason: 'RECOVERY_NONCE_MISMATCH' };
  }
  if (reservation.tokenId !== tokenId || !timingSafeEqualHex(reservation.tokenHash, sha256Hex(rawToken))) {
    return { valid: false, reason: 'RECOVERY_TOKEN_BINDING_MISMATCH' };
  }
  if (reservation.previousInstanceId !== claim.previousInstanceId || reservation.newInstanceId !== claim.newInstanceId) {
    return { valid: false, reason: 'RECOVERY_INSTANCE_BINDING_MISMATCH' };
  }
  if (reservation.previousBootFingerprint !== claim.previousBootFingerprint || reservation.currentBootFingerprint !== claim.currentBootFingerprint) {
    return { valid: false, reason: 'RECOVERY_BOOT_BINDING_MISMATCH' };
  }
  if (!timingSafeEqualHex(reservation.ticketHash, sha256Hex(claim.recoveryTicket))) {
    return { valid: false, reason: 'RECOVERY_TICKET_INVALID' };
  }
  return { valid: true };
}

export function mintRecoveryTicket(): string {
  return `${crypto.randomUUID()}.${crypto.randomBytes(16).toString('hex')}`;
}

export interface AcknowledgeStaleValidationResult {
  ok: boolean;
  status?: number;
  error?: string;
  deviceId?: string;
  attemptId?: string;
  operator?: string;
  evidence?: any;
}

export function validateAcknowledgeStaleRequest(
  task: DurableTask | undefined,
  body: any
): AcknowledgeStaleValidationResult {
  if (!task) {
    return { ok: false, status: 404, error: 'TASK_NOT_FOUND' };
  }
  if (task.backend !== 'local' || !isSideEffectCapability(task.capability)) {
    return { ok: false, status: 400, error: 'NOT_A_LOCAL_MUTATION_TASK' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'INVALID_REQUEST_BODY' };
  }
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
  if (!deviceId || !taskBelongsToDevice(task, deviceId)) {
    return { ok: false, status: 400, error: 'DEVICE_ID_MISMATCH_FOR_TASK' };
  }
  if (!isUncertainMutationTaskForDevice(task, deviceId)) {
    if (isTaskOperatorReconciledForDevice(task, deviceId)) {
      return { ok: false, status: 409, error: 'TASK_ALREADY_RECONCILED' };
    }
    return { ok: false, status: 409, error: 'TASK_NOT_IN_UNCERTAIN_MUTATION_STATE' };
  }

  const operator = typeof body.operator === 'string' ? body.operator.trim() : '';
  if (!operator || operator.length > 128) {
    return { ok: false, status: 400, error: 'OPERATOR_IDENTITY_REQUIRED' };
  }
  const evidence = body.evidence;
  const evidenceValid =
    (typeof evidence === 'string' && evidence.trim().length > 0 && evidence.trim().length <= 2000) ||
    (evidence && typeof evidence === 'object' && !Array.isArray(evidence) && JSON.stringify(evidence).length <= 4000);
  if (!evidenceValid) {
    return { ok: false, status: 400, error: 'AUDIT_EVIDENCE_REQUIRED' };
  }

  const deviceAttempts = (task.attempts || []).filter(a => a.claimedBy === deviceId);
  const uncertainAttempts = deviceAttempts.filter(a =>
    a.status === 'interrupted' ||
    ACTIVE_ATTEMPT_STATUSES.has(a.status) ||
    (a.errorCode && UNCERTAIN_MUTATION_ERROR_CODES.has(a.errorCode)) ||
    (task.status === 'cancelled' && (a.status === 'cancelled' || a.startedAt !== undefined || a.acknowledgedAt !== undefined))
  );

  let attemptId: string | undefined;
  if (uncertainAttempts.length > 0) {
    const latestUncertain = uncertainAttempts[uncertainAttempts.length - 1];
    if (typeof body.attemptId !== 'string' || body.attemptId !== latestUncertain.id) {
      return {
        ok: false,
        status: 400,
        error: `EXACT_ATTEMPT_ID_REQUIRED: expected '${latestUncertain.id}'`
      };
    }
    attemptId = latestUncertain.id;
  } else if (body.attemptId !== undefined && body.attemptId !== null && body.attemptId !== '') {
    return { ok: false, status: 400, error: 'UNEXPECTED_ATTEMPT_ID_FOR_ATTEMPTLESS_TASK' };
  }

  return { ok: true, deviceId, attemptId, operator, evidence };
}

/**
 * File-backed recovery reservation store used by Node GatewayServer for full
 * restart/concurrency parity with Cloudflare Durable Object storage.
 */
export class FileRecoveryReservationStore {
  private filePath?: string;
  private reservations = new Map<string, DeviceRecoveryReservation>();

  constructor(storageDir?: string) {
    if (storageDir && storageDir !== ':memory:') {
      if (!fs.existsSync(storageDir)) fs.mkdirSync(storageDir, { recursive: true });
      this.filePath = path.join(storageDir, 'recovery_reservations.json');
      this.load();
    }
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (data && typeof data === 'object') {
        for (const [deviceId, rec] of Object.entries(data)) {
          if (rec && typeof rec === 'object') {
            this.reservations.set(deviceId, rec as DeviceRecoveryReservation);
          }
        }
      }
    } catch (err) {
      console.error('Failed to load recovery reservations:', err);
    }
  }

  private save(): void {
    if (!this.filePath) return;
    const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(Object.fromEntries(this.reservations), null, 2), 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.filePath);
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  public get(deviceId: string): DeviceRecoveryReservation | undefined {
    return this.reservations.get(deviceId);
  }

  public set(deviceId: string, reservation: DeviceRecoveryReservation): void {
    const previous = this.reservations.get(deviceId);
    this.reservations.set(deviceId, reservation);
    try {
      this.save();
    } catch (err) {
      if (previous !== undefined) this.reservations.set(deviceId, previous);
      else this.reservations.delete(deviceId);
      throw err;
    }
  }
}
