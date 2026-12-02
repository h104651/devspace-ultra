const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { assertPrivateDirectory, assertPrivateFile, atomicJson, readBoundedJson } = require('./ipc-security');

const DELAYS = [60_000, 120_000, 300_000];

// Store only a bounded counter and cooldown, never credentials or task contents.
// An absent record is first use; invalid/unreadable state is never silently reset.
function createSessionRecoveryBudget(controlDir, deviceId, ownsWorkerLock, now = Date.now) {
  assertPrivateDirectory(controlDir);
  const hash = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
  const statePath = path.join(controlDir, hash + '.session-recovery.json');

  function read() {
    if (!ownsWorkerLock()) throw new Error('Recovery state requires verified worker ownership');
    try { fs.lstatSync(statePath); } catch (err) {
      if (err.code === 'ENOENT') return { count: 0, notBefore: 0 };
      throw err;
    }
    assertPrivateFile(statePath);
    const value = readBoundedJson(statePath, 4096);
    if (value.version !== 1 || !Number.isInteger(value.count) || value.count < 1 || value.count > DELAYS.length ||
        !Number.isSafeInteger(value.notBefore) || value.notBefore <= 0) throw new Error('Invalid recovery state');
    return value;
  }

  function remaining(state) {
    const delay = Math.max(0, state.notBefore - now());
    if (delay > DELAYS[DELAYS.length - 1]) throw new Error('Recovery clock changed; operator audit required');
    return delay;
  }

  return {
    initialDelay() { return remaining(read()); },
    reserve(stable) {
      const current = read();
      if (remaining(current) > 0) throw new Error('Recovery cooldown not elapsed');
      const count = stable ? 0 : current.count;
      const delay = DELAYS[count];
      if (delay === undefined) return undefined;
      atomicJson(statePath, { version: 1, count: count + 1, notBefore: now() + delay });
      return { count: count + 1, delay };
    }
  };
}

module.exports = { createSessionRecoveryBudget };
