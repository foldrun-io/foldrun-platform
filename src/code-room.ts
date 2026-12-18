// The room a code job takes (FOL-303 step 0; owner, 1 Dec 2026: D8).
//
// A code job's pod holds its size out of the same pool as the account's run
// pods (the plan's vCPU, memory and disk, accountCompute), and is checked
// the way a step is (pod-room.ts roomBlock, tooBig). Two things make the
// check hold across every worker copy, not just this process:
//
//   - the caller (code-jobs.ts claim) holds the account's room lock,
//     pg_advisory_xact_lock(hashtext('pod-room:<tenant>')), from this check
//     until the job is marked running — and a running job is a reservation
//     that every later check counts (codeReservations) until its pod is
//     listed, so two code workers never both take the last room;
//   - a flow's step adds the same reservations to what it sees
//     (run-k8s.ts admitPod `reserved`), so a step never starts into room a
//     code job was just given.
//
// The cluster not answering is NOT room here (unlike a step's gate): an
// untrusted job waits, until its start deadline, rather than start blind.

import { accountSegment, kc, namespace } from "./account-pod.ts";
import { accountCompute } from "./limits.ts";
import { roomBlock, roomLimits, roomTaken, tooBig, withReserved, type PodLike, type RoomLimits } from "./pod-room.ts";
import { codeReservations, type CodeJob } from "./code-jobs.ts";

/** The account's caps a code job is held to: the install's node budgets and
 *  pod count, the account's pool and its one-step maximum. */
export async function codeLimits(tenant: string): Promise<RoomLimits> {
  const a = await accountCompute(tenant);
  return {
    ...roomLimits(),
    accountGiB: a.memGiB ?? 0,
    accountVcpu: a.vcpu ?? 0,
    accountDiskGiB: a.diskGiB ?? 0,
    stepGiB: a.stepMemGiB ?? 0,
    stepVcpu: a.stepVcpu ?? 0,
    stepDiskGiB: a.stepDiskGiB ?? 0,
  };
}

/** Why a size can never run on this account (a 400 before any hold), or null. */
export async function codeNeverFits(tenant: string, size: { vcpu: number; memGiB: number; diskGiB: number }): Promise<string | null> {
  return tooBig(size.memGiB, size.vcpu, await codeLimits(tenant), size.diskGiB);
}

/** Room now, from what the cluster lists plus the code jobs admitted and not yet listed. */
export function codeRoomFrom(pods: PodLike[], seg: string, reserved: { gib: number; cpu: number; disk: number; count: number }, size: { vcpu: number; memGiB: number; diskGiB: number }, limits: RoomLimits): { ok: true } | { wait: string } | { never: string } {
  const never = tooBig(size.memGiB, size.vcpu, limits, size.diskGiB);
  if (never) return { never };
  const t = withReserved(roomTaken(pods, seg), reserved);
  const block = roomBlock(t, size.memGiB, limits, size.vcpu, size.diskGiB);
  return block ? { wait: block.why } : { ok: true };
}

export async function codeRoom(job: CodeJob, q?: Parameters<typeof codeReservations>[2]): Promise<{ ok: true } | { wait: string } | { never: string }> {
  const seg = accountSegment(job.tenant);
  if (!seg) return { never: "this organization has no sandbox name" };
  const limits = await codeLimits(job.tenant);
  // Every pod, not just the account's: the install's node budgets count them all.
  const got = await kc(["--request-timeout=15s", "get", "pods", "-n", namespace(), "-o", "json"]);
  if (got.status !== 0) return { wait: "the cluster did not answer" };
  let pods: PodLike[];
  try {
    pods = (JSON.parse(got.out).items ?? []) as PodLike[];
  } catch {
    return { wait: "the cluster's answer could not be read" };
  }
  // The reservations on the claim's own transaction (it holds the room lock); the plan's limits above are read on
  // the pool, so a worker needs a pool of two or more connections (the default is 8).
  return codeRoomFrom(pods, seg, await codeReservations(job.tenant, pods, q, job.containerId), job.size, limits);
}
