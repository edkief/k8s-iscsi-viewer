// Live zvol stats from TrueNAS, used to fill usage that kubelet/Prometheus
// cannot report: block-mode volumes (no filesystem stats) and ZFS-only truth
// (real allocated space vs thin volsize, compression, snapshot space).
//
// Transport is the TrueNAS 25.04+ native JSON-RPC 2.0 over WebSocket: there is
// no official Node client, so we hand-roll the framing over the `ws` package
// (chosen over the built-in WebSocket because it exposes rejectUnauthorized for
// self-signed NAS certs). One short-lived connection per refresh — cheap at the
// 5-minute cache cadence, and avoids persistent-connection reconnection logic.

import WebSocket from "ws";

export interface ZvolUsage {
  datasetId?: string; // TrueNAS pool.dataset id, e.g. "pool01/k8s-iscsi/pvc-<uuid>"
  usedBytes?: number; // real allocated bytes (includes snapshots)
  volsizeBytes?: number; // provisioned (thin) size
  referencedBytes?: number; // data unique to the live zvol
  logicalusedBytes?: number; // pre-compression logical size
  availableBytes?: number;
  compressRatio?: number; // e.g. 1.83
  snapshotBytes?: number; // space held by snapshots
}

// keyed by zvol path (volumeHandle minus the leading "zvol/")
export type ZvolMap = Map<string, ZvolUsage>;

// Last-known health of the TrueNAS integration, surfaced to logs and the UI so a
// blank table can be told apart from "connected, nothing matched" or "auth failed".
export interface TruenasStatus {
  configured: boolean; // both URL and API key set
  ok: boolean; // last fetch connected, authed, and queried successfully
  error?: string; // reason for the last failure when !ok
  zvolCount: number; // datasets returned by the last successful query
  checkedAt?: string; // ISO timestamp of the last fetch attempt
  fromCache?: boolean; // last call served a stale snapshot after a failure
}

let lastStatus: TruenasStatus = { configured: false, ok: false, zvolCount: 0 };

export function getTruenasStatus(): TruenasStatus {
  return lastStatus;
}

const LOG_PREFIX = "[truenas]";
function log(msg: string): void {
  console.log(`${LOG_PREFIX} ${msg}`);
}
function warn(msg: string): void {
  console.warn(`${LOG_PREFIX} ${msg}`);
}

function cacheTtlSeconds(): number {
  const v = Number(process.env.TRUENAS_CACHE_TTL_SECONDS);
  return Number.isFinite(v) && v > 0 ? v : 300; // 5 min
}

// democratic-csi freenas-iscsi sets volumeHandle = "zvol/<datasetParentName>/<id>";
// the TrueNAS pool.dataset id is that path without the "zvol/" prefix.
export function zvolKey(volumeHandle?: string): string | undefined {
  if (!volumeHandle) return undefined;
  return volumeHandle.startsWith("zvol/") ? volumeHandle.slice(5) : volumeHandle;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

// The dataset parents democratic-csi provisions into (its zfs.datasetParentName
// values), from TRUENAS_DATASET_PARENTS, comma-separated, e.g.
// "pool01/k8s-iscsi,ssd01/k8s-iscsi". Empty when unset.
//
// This matters because a pvc-<uuid> name is NOT unique across the NAS:
// replication tasks copy each zvol to a backup pool under the same name
// (e.g. pool02/k8s-backups-pool01/pvc-<uuid>). Without knowing which parent holds
// the live volume, a bare-name volumeHandle can't be told apart from its backup.
export function datasetParents(): string[] {
  return (process.env.TRUENAS_DATASET_PARENTS ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

// The volumeHandle format depends on the democratic-csi config: some deployments
// use the full "zvol/<pool>/<parent>/<name>" path, others just the bare dataset
// name ("pvc-<uuid>"). The resolver tries the full path first, then falls back to
// matching the handle's trailing name against each dataset id's basename.
//
// The basename fallback is restricted to datasets directly under the configured
// TRUENAS_DATASET_PARENTS when set. If several datasets still share the name
// (no parents configured, so the live zvol and its backup copy both match), it
// resolves to nothing rather than guessing. Showing a backup's stats is
// misleading, and deleting one leaves the real zvol and its snapshots in place.
export type ZvolResolver = (volumeHandle?: string) => ZvolUsage | undefined;

export interface ZvolResolverWithDiag extends ZvolResolver {
  // every dataset id the handle's name matched, for ambiguity diagnostics
  candidates: (volumeHandle?: string) => string[];
}

export function zvolResolver(
  map: ZvolMap,
  parents: string[] = datasetParents(),
): ZvolResolverWithDiag {
  const allowed = parents.length ? new Set(parents) : undefined;
  const byName = new Map<string, ZvolUsage[]>();
  for (const [id, usage] of map) {
    if (allowed && !allowed.has(parentOf(id))) continue;
    const list = byName.get(basename(id)) ?? [];
    list.push(usage);
    byName.set(basename(id), list);
  }
  const candidates = (volumeHandle?: string): string[] => {
    const key = zvolKey(volumeHandle);
    if (key === undefined) return [];
    if (map.has(key)) return [key];
    return (byName.get(basename(key)) ?? []).map((u) => u.datasetId ?? "?");
  };
  const resolve = ((volumeHandle?: string) => {
    const key = zvolKey(volumeHandle);
    if (key === undefined) return undefined;
    const exact = map.get(key);
    if (exact) return exact;
    const matches = byName.get(basename(key)) ?? [];
    return matches.length === 1 ? matches[0] : undefined;
  }) as ZvolResolverWithDiag;
  resolve.candidates = candidates;
  return resolve;
}

// Deep link into the TrueNAS web UI for a dataset. The pool.dataset id is the
// exact path the UI expects after /ui/datasets/, just URL-encoded (the "/"
// separators become %2F).
//
// The link is rendered in the browser, so it must use a host the user's browser
// can reach. TRUENAS_URL is the API endpoint, which is often an in-cluster
// service address unreachable from outside — so prefer the dedicated
// TRUENAS_UI_URL, falling back to TRUENAS_URL only when the two are the same
// host. Returns undefined when neither is set.
export function datasetUiUrl(datasetId: string): string | undefined {
  const base = process.env.TRUENAS_UI_URL || process.env.TRUENAS_URL;
  if (!base) return undefined;
  return `${base.replace(/\/$/, "")}/ui/datasets/${encodeURIComponent(datasetId)}`;
}

// Derive the JSON-RPC WebSocket URL from the configured base host.
function wsUrl(base: string): string {
  const trimmed = base.replace(/\/$/, "");
  const ws = trimmed.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
  return `${ws}/api/current`;
}

interface RpcResponse {
  id?: number;
  result?: unknown;
  error?: { message?: string } | null;
}

// Numeric ZFS property values arrive as { rawvalue, value, parsed }. We want the
// machine-readable parsed number; guard non-finite.
function parsed(prop: unknown): number | undefined {
  if (prop && typeof prop === "object" && "parsed" in prop) {
    const v = Number((prop as { parsed: unknown }).parsed);
    return Number.isFinite(v) ? v : undefined;
  }
  return undefined;
}

const TIMEOUT_MS = 10_000;

// `ws` honours rejectUnauthorized for self-signed NAS certs; undefined keeps the
// default (verify) behaviour.
function tlsOpts() {
  return process.env.TRUENAS_INSECURE_TLS === "true"
    ? { rejectUnauthorized: false }
    : undefined;
}

// Open one connection, authenticate, query all VOLUME datasets, close. Rejects
// on any transport/auth/protocol failure so the caller can degrade gracefully.
function queryDatasets(base: string, key: string): Promise<ZvolMap> {
  return new Promise<ZvolMap>((resolve, reject) => {
    const ws = new WebSocket(wsUrl(base), tlsOpts());

    let settled = false;
    const finish = (err: Error | null, map?: ZvolMap) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
      if (err) reject(err);
      else resolve(map ?? new Map());
    };

    const timer = setTimeout(
      () => finish(new Error("TrueNAS request timed out")),
      TIMEOUT_MS,
    );

    const send = (id: number, method: string, params: unknown[]) =>
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));

    ws.on("open", () => {
      log(`connected to ${wsUrl(base)} — authenticating`);
      send(1, "auth.login_with_api_key", [key]);
    });

    ws.on("message", (data: WebSocket.RawData) => {
      let msg: RpcResponse;
      try {
        msg = JSON.parse(data.toString()) as RpcResponse;
      } catch {
        return; // ignore non-JSON / notifications
      }
      if (msg.error) {
        finish(new Error(`TrueNAS RPC error: ${msg.error.message ?? "unknown"}`));
        return;
      }
      if (msg.id === 1) {
        if (msg.result !== true) {
          finish(new Error("TrueNAS auth failed"));
          return;
        }
        log("authenticated — querying VOLUME datasets");
        send(2, "pool.dataset.query", [[["type", "=", "VOLUME"]], {}]);
        return;
      }
      if (msg.id === 2) {
        const map: ZvolMap = new Map();
        for (const item of (msg.result as Record<string, unknown>[]) ?? []) {
          const id = item.id;
          if (typeof id !== "string") continue;
          const compress = item.compressratio;
          map.set(id, {
            datasetId: id,
            usedBytes: parsed(item.used),
            volsizeBytes: parsed(item.volsize),
            referencedBytes: parsed(item.referenced),
            logicalusedBytes: parsed(item.logicalused),
            availableBytes: parsed(item.available),
            snapshotBytes: parsed(item.usedbysnapshots),
            compressRatio: parsed(compress),
          });
        }
        finish(null, map);
      }
    });

    ws.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    ws.on("close", () => finish(new Error("TrueNAS connection closed early")));
  });
}

// The TrueNAS query is comparatively expensive and zvol stats change slowly, so
// cache it on a longer TTL than the live refresh — same shape as getHistoric().
let cache: { map: ZvolMap; at: number } | null = null;
let inflight: Promise<ZvolMap> | null = null;

async function getZvols(base: string, key: string): Promise<ZvolMap> {
  const ttlMs = cacheTtlSeconds() * 1000;
  const now = Date.now();
  if (cache && now - cache.at < ttlMs) return cache.map;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const map = await queryDatasets(base, key);
      cache = { map, at: Date.now() };
      lastStatus = {
        configured: true,
        ok: true,
        zvolCount: map.size,
        checkedAt: new Date().toISOString(),
      };
      log(`query ok — ${map.size} zvol dataset(s)`);
      return map;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const served = cache?.map;
      warn(
        `query failed: ${msg}${
          served ? ` — serving cached snapshot (${served.size} zvols)` : ""
        }`,
      );
      lastStatus = {
        configured: true,
        ok: false,
        error: msg,
        zvolCount: served?.size ?? 0,
        checkedAt: new Date().toISOString(),
        fromCache: !!served,
      };
      // Serve last good snapshot on transient failure; empty otherwise.
      return served ?? new Map();
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

// Returns null (rather than throwing) when TrueNAS is not configured or the
// fetch fails entirely, so the volume listing degrades to k8s+Prometheus data.
export async function fetchZvolUsage(): Promise<ZvolMap | null> {
  const base = process.env.TRUENAS_URL;
  const key = process.env.TRUENAS_API_KEY;
  if (!base || !key) {
    // A half-configured deployment (only one var set) is almost always a mistake
    // — call it out rather than silently disabling.
    if (base || key) {
      warn(
        `disabled — only ${base ? "TRUENAS_URL" : "TRUENAS_API_KEY"} is set; both are required`,
      );
    }
    lastStatus = { configured: false, ok: false, zvolCount: 0 };
    return null;
  }
  try {
    return await getZvols(base, key);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warn(`unexpected failure: ${msg}`);
    lastStatus = {
      configured: true,
      ok: false,
      error: msg,
      zvolCount: 0,
      checkedAt: new Date().toISOString(),
    };
    return null;
  }
}

// Destroy a zvol and everything beneath it (snapshots included) on TrueNAS. This
// is what unblocks a PV stuck in Released: ZFS refuses to delete a dataset that
// still has snapshots, so the CSI DeleteVolume keeps failing — `recursive` clears
// the snapshots and `force` releases any holds. One short-lived connection, same
// framing as queryDatasets. Rejects on any transport/auth/RPC failure.
export async function deleteDataset(datasetId: string): Promise<void> {
  const base = process.env.TRUENAS_URL;
  const key = process.env.TRUENAS_API_KEY;
  if (!base || !key) throw new Error("TrueNAS not configured");

  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(wsUrl(base), tlsOpts());

    let settled = false;
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(
      () => finish(new Error("TrueNAS request timed out")),
      TIMEOUT_MS,
    );

    const send = (id: number, method: string, params: unknown[]) =>
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));

    ws.on("open", () => send(1, "auth.login_with_api_key", [key]));

    ws.on("message", (data: WebSocket.RawData) => {
      let msg: RpcResponse;
      try {
        msg = JSON.parse(data.toString()) as RpcResponse;
      } catch {
        return; // ignore non-JSON / notifications
      }
      if (msg.error) {
        finish(new Error(`TrueNAS RPC error: ${msg.error.message ?? "unknown"}`));
        return;
      }
      if (msg.id === 1) {
        if (msg.result !== true) {
          finish(new Error("TrueNAS auth failed"));
          return;
        }
        log(`deleting dataset ${datasetId} (recursive, force)`);
        send(2, "pool.dataset.delete", [datasetId, { recursive: true, force: true }]);
        return;
      }
      if (msg.id === 2) {
        log(`deleted dataset ${datasetId}`);
        finish(null);
      }
    });

    ws.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    ws.on("close", () => finish(new Error("TrueNAS connection closed early")));
  });

  // Drop the cached zvol snapshot so the destroyed dataset stops appearing on the
  // next listing refresh rather than lingering for up to a full cache TTL.
  cache = null;
}
