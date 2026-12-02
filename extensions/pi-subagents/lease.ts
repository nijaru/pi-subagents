import * as fs from "node:fs";

/** Cooperative ownership. A crashed owner leaves its lease for explicit reconciliation. */
export function acquireLease(lock: string, runId: string, subject: string): () => void {
  let fd: number;
  try { fd = fs.openSync(lock, "wx", 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`${subject} is already owned. Lock: ${lock}. If its parent crashed, verify the old child has stopped before removing the lock.`);
  }
  try { fs.writeFileSync(fd, JSON.stringify({ parentPid: process.pid, runId })); }
  catch (error) { fs.unlinkSync(lock); throw error; }
  finally { fs.closeSync(fd); }
  let released = false;
  return () => {
    if (released) return;
    fs.unlinkSync(lock);
    released = true;
  };
}
