import type { SleepRequest } from '../sleep.js';
import type { CloseReason, JobSpec, Lease, LeaseState, Micro } from '../types.js';

/** The host answered with a non-2xx status. */
export class HostError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    /** The host's whole answer, unvalidated. */
    readonly body?: unknown,
  ) {
    super(`host answered ${status} ${error}`);
    this.name = 'HostError';
  }
}

export interface OpenResult {
  leaseId: string;
  state: LeaseState;
  closedReason?: CloseReason;
  error?: string;
}

export interface TickResult {
  paidIntervals: number;
  /** Epoch ms. A host always sends it on an accepted tick; a tenant that gets none pays no further tick. */
  paidThrough?: number;
  duplicate: boolean;
}

export interface HostApi {
  open(job: JobSpec): Promise<OpenResult>;
  /** `deadline` (epoch ms): the call must not be in flight after it. */
  tick(leaseId: string, index: number, opts?: { deadline?: number }): Promise<TickResult>;
  /** `priority` and `deadline` as for a tick: the door's read just before a tick uses both. */
  status(leaseId: string, opts?: { priority?: 'high'; deadline?: number }): Promise<Lease>;
  /** Every part of result.json, joined. */
  output(leaseId: string): Promise<Buffer>;
  /** One part of result.json as the host answers it (base64 `data`). */
  outputPart(leaseId: string, part: number): Promise<OutputPart>;
  /** The door only: turns a home lease's web address off, on, or to static files only at its host (`POST /v1/leases/:id/web`). */
  web?(leaseId: string, on: boolean | 'static'): Promise<void>;
  /** The door only: puts a home to sleep (`POST /v1/leases/:id/sleep`). `allowShort`: take a schedule its paid time does not reach yet. */
  sleep?(leaseId: string, ask: SleepRequest & { allowShort?: boolean }): Promise<Lease>;
  /** The door only: wakes a sleeping home and ends its schedule (`POST /v1/leases/:id/wake`). */
  wake?(leaseId: string): Promise<Lease>;
  /** Everything paid so far through this API. */
  spent(): Micro;
  /** The door only: what this tick cost, by `spent`, is in the caller's own books now. Told once the tick has ended, however it did. */
  booked?(leaseId: string, index: number): void;
}

export interface OutputPart {
  part: number;
  parts: number;
  data: string;
}
