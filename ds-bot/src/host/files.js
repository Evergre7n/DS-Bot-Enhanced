// Modified from upstream Fei-Craft/DS-Bot (Apache-2.0): local performance, reliability & privacy enhancements (see MODIFICATIONS.md).
import { renameSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

// On Windows a file cannot be replaced while another program has it open: another DSH
// reading the team's state, the search indexer, a virus scanner, a sync client. Those
// readers let go within moments.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY'])
const TRIES = 60
const WAIT_MS = 40

/**
 * Moves `temp` over `path`, trying again for a moment while Windows reports `path` busy.
 * `check` runs before each new try and throws to stop, as when the lock that allows the
 * write was lost in the meantime.
 */
export async function replaceFile(temp, path, check = () => {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rename(temp, path)
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= TRIES || !BUSY.has(error?.code)) throw error
      // Real filesystem contention must clear even while tests freeze application timers.
      const jitter = Math.floor(Math.random() * 25)
      await delay(Math.min(350, WAIT_MS * attempt) + jitter)
      check()
    }
  }
}

const SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

export function replaceFileSync(temp, path) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return renameSync(temp, path)
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= TRIES || !BUSY.has(error?.code)) throw error
      const waitMs = Math.min(120, 15 * attempt)
      try {
        Atomics.wait(SYNC_SLEEP_BUF, 0, 0, waitMs)
      } catch {
        const waitUntil = Date.now() + waitMs
        while (Date.now() < waitUntil) { /* fallback only on worker threads disallowing Atomics.wait */ }
      }
    }
  }
}
