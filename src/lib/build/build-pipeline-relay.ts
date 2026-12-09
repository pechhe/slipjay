import { gzipSync } from "node:zlib";
import type { QueueSnapshot } from "../runner/runner-types.ts";

/** How often the relay pushes with nothing new; HQ treats pipeline data older than three hours as stale. */
export const PIPELINE_RELAY_INTERVAL_MS = 30 * 60 * 1000;
/** How long after a new ledger event the relay pushes, so a burst of events goes in one pass. */
export const PIPELINE_RELAY_WAKE_DELAY_MS = 5_000;
/** One batch's body stays well under HQ's 4 MiB cap; a larger page is read again with a lower `limit`. */
export const PIPELINE_RELAY_MAX_BODY_BYTES = 3 * 1024 * 1024;
/** Each local read and each POST is aborted after this long. */
export const PIPELINE_RELAY_TIMEOUT_MS = 30_000;
/** A body this size or larger goes gzipped (`Content-Encoding: gzip`); a smaller one gains too little to compress. */
export const PIPELINE_RELAY_GZIP_MIN_BYTES = 1024;
/** How long the relay sends plain JSON after an HQ that cannot read gzip refused it, before trying gzip again. */
export const PIPELINE_RELAY_PLAIN_FALLBACK_MS = 60 * 60 * 1000;
const MAX_PAGE_LIMIT = 1000;
/** Pages one pass sends at most, so a pass always ends; the next timer carries on from HQ's cursor. */
const MAX_PAGES_PER_PASS = 200;
const MAX_REWINDS_PER_PASS = 5;

/** One page of the runner's `GET /v1/metrics/events` export. */
export type PipelinePage = { events: unknown[]; nextSeq: number; hasMore: boolean };
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** HQ's answer to a page: its cursor after storing it, a cursor that differs from `since`, or no usable answer. */
type HqAnswer = { kind: "stored"; cursor: number } | { kind: "rewind"; cursor: number } | { kind: "failed"; reason: string };

const cursorOf = (value: unknown): number | null => {
  const cursor = (value as { cursor?: unknown } | null)?.cursor;
  return typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : null;
};

/**
 * Pushes the runner's metrics export to HQ's `POST {origin}/api/build/runner/pipeline` on its own timer, since HQ cannot
 * reach the runner. HQ is the cursor authority: the relay learns HQ's cursor with an empty probe on its first pass,
 * then starts each later pass from the cursor HQ last answered, so a steady pass is one accepted POST, and follows HQ's
 * 409 rewinds whenever that cursor has moved. Bodies of `PIPELINE_RELAY_GZIP_MIN_BYTES` or more go gzipped; an HQ that
 * refuses them (415 or 400, as one deployed before it read gzip does) gets the same body as plain JSON, and once it
 * answers that (200 or 409), plain JSON for `PIPELINE_RELAY_PLAIN_FALLBACK_MS` after. Nothing here touches the ledger's writers, the landing queue or the
 * receipt drain, every wait is bounded, and every failure is logged and dropped; the next timer starts over.
 */
export function createPipelineRelay(options: {
  origin: string; token: string;
  /** The local export, `GET /v1/metrics/events?since=&limit=`; throws when it cannot answer within the signal. */
  readPage(since: number, limit: number, signal: AbortSignal): Promise<PipelinePage>;
  /** The watch snapshot's ledger-only release projection, captured once per pass (including idle keepalives). */
  readReleaseState?(): Pick<QueueSnapshot, "observedAt" | "repositories">;
  /** The ledger's new events; each one schedules a pass shortly after it, so HQ follows the runner within seconds. */
  subscribe?(listener: () => void): () => void;
  intervalMs?: number; wakeDelayMs?: number; timeoutMs?: number; maxBodyBytes?: number; fetch?: Fetch; log?(message: string): void;
}) {
  const origin = options.origin.trim(), token = options.token.trim();
  if (!origin || !token) throw new Error("The pipeline relay needs HQ's origin and YARDSMITH_SLIPJAY_BUILD_TOKEN");
  const url = new URL("/api/build/runner/pipeline", origin).toString();
  const call = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? PIPELINE_RELAY_TIMEOUT_MS;
  const maxBytes = options.maxBodyBytes ?? PIPELINE_RELAY_MAX_BODY_BYTES;
  const log = options.log ?? ((message: string) => console.error(`pipeline relay: ${message}`));
  let timer: ReturnType<typeof setInterval> | undefined, wake: ReturnType<typeof setTimeout> | undefined, unsubscribe: (() => void) | undefined;
  let running: Promise<void> | undefined, again = false, closed = false;
  /** HQ's cursor as it last answered; a pass starts there instead of probing, and a 409 corrects it. */
  let hqCursor: number | undefined;
  /** Until when bodies go as plain JSON, because HQ refused a gzipped one. */
  let plainUntil = 0;
  const stopped = new AbortController();
  const bounded = () => AbortSignal.any([stopped.signal, AbortSignal.timeout(timeoutMs)]);

  function send(body: string, gzip: boolean): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/json", authorization: `Bearer ${token}` };
    if (gzip) headers["content-encoding"] = "gzip";
    return call(url, { method: "POST", redirect: "error", signal: bounded(), body: gzip ? new Uint8Array(gzipSync(body)) : body, headers });
  }

  async function post(body: string): Promise<HqAnswer> {
    let response: Response;
    try {
      const gzip = Buffer.byteLength(body) >= PIPELINE_RELAY_GZIP_MIN_BYTES && Date.now() >= plainUntil;
      response = await send(body, gzip);
      if (gzip && (response.status === 415 || response.status === 400)) {
        const refused = response.status;
        await response.body?.cancel().catch(() => {});
        response = await send(body, false);
        // Only an HQ that reads the same body as plain JSON could not read the gzip; a body it refuses either way, or an
        // HQ that failed on the retry, is no reason to stop compressing.
        if (response.status === 200 || response.status === 409) {
          plainUntil = Date.now() + PIPELINE_RELAY_PLAIN_FALLBACK_MS;
          log(`HQ refused a gzipped body (HTTP ${refused}); sending plain JSON for the next hour`);
        }
      }
    } catch (error) { return { kind: "failed", reason: (error as Error).name === "TimeoutError" ? "HQ did not answer in time" : "HQ could not be reached" }; }
    const reply = await response.json().catch(() => null);
    const cursor = cursorOf(reply);
    if (response.status === 200 && cursor !== null) return { kind: "stored", cursor: hqCursor = cursor };
    if (response.status === 409 && cursor !== null) return { kind: "rewind", cursor: hqCursor = cursor };
    return { kind: "failed", reason: `HQ answered HTTP ${response.status}` };
  }

  /** The page after `since`, read again with a lower `limit` until its body fits HQ's cap. */
  async function boundedPage(since: number, releaseState: ReturnType<NonNullable<typeof options.readReleaseState>> | undefined) {
    for (let limit = MAX_PAGE_LIMIT; ; limit = Math.floor(limit / 2)) {
      const page = await options.readPage(since, limit, bounded());
      const body = JSON.stringify({ since, events: page.events, nextSeq: page.nextSeq, hasMore: page.hasMore, ...releaseState });
      if (Buffer.byteLength(body) <= maxBytes) return { page, body };
      if (limit === 1) throw new Error(`the event after ${since} is larger than ${maxBytes} bytes`);
    }
  }

  /**
   * One pass: send pages from HQ's last cursor until the export is caught up. Only a relay that has not heard HQ's
   * cursor yet asks for it first with an empty page; starting every pass that way would cost a 409 each time.
   */
  async function pass(): Promise<void> {
    const releaseState = options.readReleaseState?.();
    let since = hqCursor ?? 0, rewinds = 0, probing = hqCursor === undefined;
    for (let pages = 0; pages < MAX_PAGES_PER_PASS && !closed;) {
      const sending = probing ? { page: { events: [], nextSeq: since, hasMore: false },
        body: JSON.stringify({ since, events: [], nextSeq: since, hasMore: false, ...releaseState }) } : await boundedPage(since, releaseState);
      if (Buffer.byteLength(sending.body) > maxBytes) throw new Error(`the repository summary is larger than ${maxBytes} bytes`);
      const answer = await post(sending.body);
      if (answer.kind === "failed") return log(answer.reason);
      if (answer.kind === "rewind") {
        if (++rewinds > MAX_REWINDS_PER_PASS) return log("HQ's cursor kept moving; trying again next time");
        since = answer.cursor; probing = false;
        continue;
      }
      since = answer.cursor;
      if (probing) { probing = false; continue; }
      pages++;
      if (!sending.page.hasMore) return;
    }
  }

  /** Runs a pass now; one asked for while a pass runs follows it, since that pass may have read the export too early. */
  function run(): void {
    if (closed) return;
    if (running) { again = true; return; }
    running = pass().catch((error) => log(`${(error as Error).message}`)).finally(() => {
      running = undefined;
      if (again) { again = false; run(); }
    });
  }
  function soon(): void {
    if (closed || wake) return;
    wake = setTimeout(() => { wake = undefined; run(); }, options.wakeDelayMs ?? PIPELINE_RELAY_WAKE_DELAY_MS);
    wake.unref?.();
  }
  return {
    /** Begins the timer and the ledger subscription, and runs a first pass now. */
    start() {
      if (closed || timer) return;
      timer = setInterval(run, options.intervalMs ?? PIPELINE_RELAY_INTERVAL_MS); timer.unref?.();
      unsubscribe = options.subscribe?.(soon);
      run();
    },
    /** Resolves when the pass in flight, if any, has ended. */
    async idle() { while (running) await running; },
    close() { closed = true; stopped.abort(); unsubscribe?.(); if (timer) clearInterval(timer); if (wake) clearTimeout(wake); },
  };
}

/** Reads the runner's own export over its loopback API, so the read is bounded like any other request. */
export function localPipelineReader(input: { baseUrl: string; token: string; fetch?: Fetch }) {
  const call = input.fetch ?? fetch;
  return async (since: number, limit: number, signal: AbortSignal): Promise<PipelinePage> => {
    const response = await call(`${input.baseUrl}/v1/metrics/events?since=${since}&limit=${limit}`, { signal, headers: { authorization: `Bearer ${input.token}` } });
    if (!response.ok) throw new Error(`the runner's export answered HTTP ${response.status}`);
    const page = await response.json() as Partial<PipelinePage>;
    if (!Array.isArray(page.events) || typeof page.nextSeq !== "number" || typeof page.hasMore !== "boolean") throw new Error("the runner's export returned an unreadable page");
    return { events: page.events, nextSeq: page.nextSeq, hasMore: page.hasMore };
  };
}
