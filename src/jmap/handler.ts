import { inArray, sql } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import type { AppDatabase } from "@mailflare/plugin-sdk/host/db";
import { jmapChanges } from "@mailflare/plugin-sdk/host/db/schema";
import { authenticateApiRequest, hasScope } from "@mailflare/plugin-sdk/host/lib/api/key-auth";
import { allowAppPasswordGuess, basicPassword } from "@mailflare/plugin-sdk/host/lib/auth/app-passwords";
import type { JmapAreaAdapter } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { areaProbeQuery } from "@mailflare/plugin-sdk/host/lib/jmap/changes";
import { LIMITS } from "./constants";
import { corsHeaders, JmapError, problemResponse } from "./errors";
import { readBlob, storeUpload } from "./blobs";
import { parsePingSeconds, tryDecodeURIComponent } from "./request-utils";
import { processRequest, validateRequest } from "./processor";
import { buildSession, jmapOrigin } from "./session";
import { getEmailState } from "./state";
import { listAccessibleMailboxIdSet } from "./access";
import { areaContext, loadJmapAreas } from "./areas";
import type { JmapContext } from "./types";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders() };

/** A blob that mail does not own may belong to a visible area (card photos, for example). */
async function areaBlob(ctx: JmapContext, blobId: string) {
	const areas = await loadJmapAreas(ctx);
	for (const area of areas) {
		if (!area.readBlob) continue;
		try {
			const capability = await area.accountCapability(areaContext(ctx, area, null));
			if (!capability) continue;
			const blob = await area.readBlob(areaContext(ctx, area, null), blobId);
			if (blob) return blob;
		} catch (error) {
			console.error(`JMAP ${area.area} blob read failed`, error);
		}
	}
	return null;
}

/**
 * Entry point for every /jmap/* path and /.well-known/jmap. Returns null for
 * paths it does not own so the caller can fall through.
 */
export async function handleJmapRequest(request: Request, env: CloudflareEnv): Promise<Response | null> {
	const url = new URL(request.url);
	let path = url.pathname;

	if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
	if (path === "/.well-known/jmap") {
		// Answer in place when credentials are present: iOS (CFNetwork) drops the Authorization header when
		// following a redirect, so a 301 to /jmap/session reaches us unauthenticated and the client sees 401.
		// Clients that were handed this URL as their server address may also POST API requests to it.
		const hasCredentials = !!request.headers.get("Authorization");
		if (request.method === "GET" && !hasCredentials) return Response.redirect(`${url.origin}/jmap/session`, 301);
		path = request.method === "POST" ? "/jmap/api" : "/jmap/session";
	}
	if (!path.startsWith("/jmap/")) return null;

	// Basic carries the key as a password: a key not seen recently spends the guess budget. Plain HTTP stays
	// accepted for existing LAN/Docker clients (unlike the DAV/IMAP helper, which requires HTTPS).
	const basic = basicPassword(request);
	if (basic !== null) {
		if (!(await allowAppPasswordGuess(env, request, basic))) return new Response(JSON.stringify({ error: "Too many attempts" }), { status: 429, headers: { ...JSON_HEADERS, "Retry-After": "60" } });
	}
	const auth = await authenticateApiRequest(env, request, "jmap");
	if (!auth) {
		return new Response(JSON.stringify({ error: "Unauthorized" }), {
			status: 401,
			headers: { ...JSON_HEADERS, "WWW-Authenticate": 'Basic realm="Mailflare JMAP", Bearer' },
		});
	}
	if (!hasScope(auth.scopes, "jmap")) {
		return new Response(JSON.stringify({ error: "This API key does not have the jmap scope" }), { status: 403, headers: JSON_HEADERS });
	}
	const ctx: JmapContext = { env, db: getDb(env), auth, accountId: auth.userId, origin: jmapOrigin(env, request), createdIds: {} };

	if (path === "/jmap/session" && request.method === "GET") {
		const areas = await loadJmapAreas(ctx);
		return new Response(JSON.stringify(await buildSession(ctx, "", areas)), { headers: JSON_HEADERS });
	}

	if (path === "/jmap/api" && request.method === "POST") {
		const length = Number(request.headers.get("content-length") ?? 0);
		if (Number.isFinite(length) && length > LIMITS.maxSizeRequest) return problemResponse("limit", 400, "Request too large", { limit: "maxSizeRequest" });
		// A chunked request has no Content-Length: count the bytes actually received before parsing.
		let raw: ArrayBuffer;
		try {
			raw = await request.arrayBuffer();
		} catch {
			return problemResponse("notJSON", 400, "Body is not valid JSON");
		}
		if (raw.byteLength > LIMITS.maxSizeRequest) return problemResponse("limit", 400, "Request too large", { limit: "maxSizeRequest" });
		let body: unknown;
		try {
			body = JSON.parse(new TextDecoder().decode(raw));
		} catch {
			return problemResponse("notJSON", 400, "Body is not valid JSON");
		}
		try {
			const response = await processRequest(ctx, validateRequest(body));
			return new Response(JSON.stringify(response), { headers: JSON_HEADERS });
		} catch (error) {
			if (error instanceof JmapError) return problemResponse(error.type, 400, error.message, error.extra);
			throw error;
		}
	}

	const download = path.match(/^\/jmap\/download\/([^/]+)\/([^/]+)\/(.*)$/);
	if (download && request.method === "GET") {
		const [, accountId, blobId, rawName] = download;
		const decodedAccountId = tryDecodeURIComponent(accountId);
		const decodedBlobId = tryDecodeURIComponent(blobId);
		const decodedName = tryDecodeURIComponent(rawName);
		if (decodedAccountId === null || decodedBlobId === null || decodedName === null) return new Response("Bad request", { status: 400, headers: corsHeaders() });
		if (decodedAccountId !== ctx.accountId) return new Response("Not found", { status: 404, headers: corsHeaders() });
		const blob = (await readBlob(ctx, decodedBlobId)) ?? (await areaBlob(ctx, decodedBlobId));
		if (!blob) return new Response("Not found", { status: 404, headers: corsHeaders() });
		const name = decodedName || blob.name || "blob";
		const type = url.searchParams.get("type") || blob.type;
		return new Response(blob.body, {
			headers: {
				"Content-Type": type,
				"Content-Length": String(blob.size),
				"Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
				"Cache-Control": "private, max-age=3600",
				"Content-Security-Policy": "default-src 'none'; sandbox",
				"X-Content-Type-Options": "nosniff",
				...corsHeaders(),
			},
		});
	}

	const upload = path.match(/^\/jmap\/upload\/([^/]+)$/);
	if (upload && request.method === "POST") {
		const uploadAccountId = tryDecodeURIComponent(upload[1]);
		if (uploadAccountId !== ctx.accountId) return problemResponse("accountNotFound", 404, "Unknown account");
		const type = request.headers.get("content-type") || "application/octet-stream";
		const disposition = request.headers.get("content-disposition") ?? "";
		const name = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i)?.[1] ?? null;
		const stored = await storeUpload(ctx, await request.arrayBuffer(), type, name ? (tryDecodeURIComponent(name) ?? name) : null);
		if (!stored) return problemResponse("limit", 413, "Upload too large", { limit: "maxSizeUpload" });
		return new Response(JSON.stringify(stored), { status: 201, headers: JSON_HEADERS });
	}

	if (path === "/jmap/eventsource" && request.method === "GET") {
		return eventSource(ctx, url);
	}

	return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: JSON_HEADERS });
}

const EVENT_POLL_MS = 2_000;
const EVENT_FULL_REFRESH_MS = 30_000;
/** A stream closes cleanly after this many D1 queries, well under the paid Workers limit of 1,000. */
const EVENT_QUERY_BUDGET = 500;
const EVENT_TYPES = ["Mailbox", "Email", "Thread", "Label"] as const;
type EventType = (typeof EVENT_TYPES)[number];
const DEFAULT_EVENT_TYPES: readonly EventType[] = ["Mailbox", "Email", "Thread"];

type RequestedSpec = { mode: "default" | "all" | "explicit"; names: Set<string> };
type RequestedArea = { adapter: JmapAreaAdapter; eventTypes: string[]; collectionId: string };

/** `types` from the EventSource URL: a comma list or `*`; absent means the standard types, never the custom Label. */
function parseRequestedSpec(raw: string | null): RequestedSpec {
	if (raw === null || raw === "") return { mode: "default", names: new Set() };
	if (raw.trim() === "*") return { mode: "all", names: new Set() };
	return { mode: "explicit", names: new Set(raw.split(",").map((part) => part.trim()).filter(Boolean)) };
}

/** Resolve requested mail types and visible areas; unrequested or hidden areas are not touched. */
async function resolveRequested(ctx: JmapContext, raw: string | null): Promise<{ mailTypes: Set<EventType>; areas: RequestedArea[] }> {
	const spec = parseRequestedSpec(raw);
	const needsAreas = spec.mode !== "explicit" || [...spec.names].some((name) => !(EVENT_TYPES as readonly string[]).includes(name));
	const adapters = needsAreas ? await loadJmapAreas(ctx) : [];
	const mailTypes = new Set<EventType>();
	if (spec.mode === "default") for (const type of DEFAULT_EVENT_TYPES) mailTypes.add(type);
	else if (spec.mode === "all") for (const type of EVENT_TYPES) mailTypes.add(type);
	else for (const name of spec.names) if ((EVENT_TYPES as readonly string[]).includes(name)) mailTypes.add(name as EventType);
	const areas: RequestedArea[] = [];
	for (const adapter of adapters) {
		try {
			const eventTypes = spec.mode === "explicit" ? adapter.eventTypes.filter((type) => spec.names.has(type)) : [...adapter.eventTypes];
			if (!eventTypes.length) continue;
			const capability = await adapter.accountCapability(areaContext(ctx, adapter, null));
			if (!capability) continue;
			const collectionId = adapter.collectionId(areaContext(ctx, adapter, null));
			if (typeof collectionId !== "string" || !collectionId) continue;
			areas.push({ adapter, eventTypes, collectionId });
		} catch (error) {
			console.error("JMAP event source area failed", error);
		}
	}
	return { mailTypes, areas };
}

function mailboxProbeQueries(db: AppDatabase, mailboxIds: string[]) {
	const chunks: string[][] = [];
	for (let offset = 0; offset < mailboxIds.length; offset += 5) chunks.push(mailboxIds.slice(offset, offset + 5));
	return chunks.map((chunk) =>
		db.all<{ seq: number | null }>(sql.join(chunk.map((id) => sql`SELECT (SELECT max(seq) FROM jmap_changes WHERE mailbox_id = ${id}) AS seq`), sql` UNION ALL `)),
	);
}

function maxMailProbe(results: Array<Array<{ seq: number | null }>>): string {
	return String(Math.max(0, ...results.flat().map((row) => Number(row?.seq ?? 0))));
}

/** Batchable form of the mail probe: one grouped max query per chunk of five mailboxes. */
function mailboxBatchProbeQueries(db: AppDatabase, mailboxIds: string[]) {
	const chunks: string[][] = [];
	for (let offset = 0; offset < mailboxIds.length; offset += 5) chunks.push(mailboxIds.slice(offset, offset + 5));
	return chunks.map((chunk) =>
		db
			.select({ seq: sql<number | null>`max(${jmapChanges.seq})` })
			.from(jmapChanges)
			.where(inArray(jmapChanges.mailboxId, chunk)),
	);
}

/**
 * The cheap state probe: the newest change-log sequence of each mailbox the
 * account can see, in one row per mailbox read through the (mailbox_id, seq)
 * index. This runs every EVENT_POLL_MS per connected client; the full state
 * (including access fingerprint and promotions modes) is only recomputed when
 * the probe moves or every EVENT_FULL_REFRESH_MS.
 */
async function probeChangeLog(ctx: JmapContext, mailboxIds: string[]): Promise<string> {
	if (mailboxIds.length === 0) return "0";
	const results = await Promise.all(mailboxProbeQueries(ctx.db, mailboxIds).map((query) => query));
	return maxMailProbe(results as Array<Array<{ seq: number | null }>>);
}

function areaSeqMap(rows: unknown, collectionIds: string[]): Map<string, number> {
	const result = new Map<string, number>(collectionIds.map((id) => [id, 0]));
	if (Array.isArray(rows)) {
		for (const row of rows as Array<{ collectionId?: unknown; seq?: unknown }>) {
			if (typeof row?.collectionId === "string") result.set(row.collectionId, Number(row.seq ?? 0));
		}
	}
	return result;
}

function sameSeqs(left: Map<string, number>, right: Map<string, number>): boolean {
	if (left.size !== right.size) return false;
	for (const [key, value] of left) if (right.get(key) !== value) return false;
	return true;
}

type BatchRunner = (items: unknown[]) => Promise<unknown[]>;

/** `db.batch` when the active database adapter has one (some adapters expose it through a proxy). */
function batchRunner(db: unknown): BatchRunner | null {
	if (!db || typeof db !== "object") return null;
	const candidate: unknown = Reflect.get(db, "batch");
	if (typeof candidate !== "function") return null;
	const batch = candidate as (this: unknown, items: never[]) => Promise<unknown[]>;
	return (items) => batch.call(db, items as never);
}

/**
 * One probe for mail and all requested areas. With a database batch the mail
 * probe statements and the one area probe query (a max subquery per collection,
 * UNION ALL) share one round trip and the counted proxy charges one query;
 * otherwise the area query runs beside the mail probe and counts once itself.
 */
async function probeAll(
	ctx: JmapContext,
	rawDb: AppDatabase,
	mailRequested: boolean,
	mailboxIds: string[],
	areas: RequestedArea[],
): Promise<{ mailProbe: string; areaSeqs: Map<string, number> | null }> {
	const collectionIds = areas.map((area) => area.collectionId);
	if (collectionIds.length === 0) {
		const mailProbe = mailRequested ? await probeChangeLog(ctx, mailboxIds) : "";
		return { mailProbe, areaSeqs: new Map() };
	}
	const runBatch = batchRunner(ctx.db);
	if (runBatch) {
		const mailQueries = mailRequested && mailboxIds.length > 0 ? mailboxBatchProbeQueries(rawDb, mailboxIds) : [];
		const queries = [...mailQueries, areaProbeQuery(rawDb, collectionIds)];
		try {
			const results = await runBatch(queries);
			const mailResults = results.slice(0, mailQueries.length);
			const mailProbe = mailRequested ? (mailboxIds.length ? maxMailProbe(mailResults as Array<Array<{ seq: number | null }>>) : "0") : "";
			return { mailProbe, areaSeqs: areaSeqMap(results[mailQueries.length], collectionIds) };
		} catch (error) {
			// A failing area probe must never take mail push down: retry the mail probe alone.
			if (!mailRequested) {
				console.error("JMAP area probe failed", error);
				return { mailProbe: "", areaSeqs: null };
			}
			const mailProbe = await probeChangeLog(ctx, mailboxIds);
			console.error("JMAP area probe failed", error);
			return { mailProbe, areaSeqs: null };
		}
	}
	const mailPromise = mailRequested ? probeChangeLog(ctx, mailboxIds) : Promise.resolve("");
	const areaPromise = areaProbeQuery(ctx.db, collectionIds).catch((error) => {
		console.error("JMAP area probe failed", error);
		return null;
	});
	const [mailProbe, areaRows] = await Promise.all([mailPromise, areaPromise]);
	return { mailProbe, areaSeqs: areaRows === null ? null : areaSeqMap(areaRows, collectionIds) };
}

async function recomputeStates(
	ctx: JmapContext,
	mailTypes: Set<EventType> | null,
	areas: RequestedArea[] | null,
): Promise<Map<string, string>> {
	const tokens = new Map<string, string>();
	if (mailTypes && mailTypes.size > 0) {
		const state = await getEmailState(ctx);
		for (const type of mailTypes) tokens.set(type, state);
	}
	for (const area of areas ?? []) {
		try {
			const states = await area.adapter.states(areaContext(ctx, area.adapter, {}, ctx.db));
			if (!states) continue;
			for (const type of area.eventTypes) {
				const token = states[type];
				if (typeof token === "string") tokens.set(type, token);
			}
		} catch (error) {
			console.error(`JMAP ${area.adapter.area} states failed`, error);
		}
	}
	return tokens;
}

/**
 * Server-sent events (RFC 8620 §7.3). Changes become visible within about two
 * seconds through the one-row change-log probe; `ping` sends keepalive events
 * on their own schedule (`0` sends none) and `closeafter=state` ends the
 * response after a state event. The Label type is only included when the
 * client asked for it (or `types=*`). Area types join only when their area is
 * visible and requested. Errors close the stream cleanly.
 */
async function eventSource(ctx: JmapContext, url: URL): Promise<Response> {
	const ping = parsePingSeconds(url.searchParams.get("ping"));
	const closeAfter = url.searchParams.get("closeafter") === "state";
	const { mailTypes, areas } = await resolveRequested(ctx, url.searchParams.get("types"));
	const mailRequested = mailTypes.size > 0;
	const encoder = new TextEncoder();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;
	let mailboxIds: string[] = [];
	let lastMailProbe = "";
	let lastAreaSeqs = new Map<string, number>();
	let lastTypeStates = new Map<string, string>();
	let elapsedSinceEvent = 0;
	let sinceFull = 0;
	let queries = 0;
	const rawDb = ctx.env?.DB;
	const countedRawDb = rawDb
		? new Proxy(rawDb, {
				get(target, property) {
					const value = Reflect.get(target, property, target);
					if (typeof value !== "function") return value;
					if (property !== "prepare" && property !== "batch" && property !== "exec") return value.bind(target);
					return (...args: unknown[]) => {
						queries += 1;
						return value.apply(target, args);
					};
				},
			})
		: rawDb;
	const countedEnv = rawDb && countedRawDb !== rawDb
		? (new Proxy(ctx.env, {
				get(target, property) {
					if (property === "DB") return countedRawDb;
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as CloudflareEnv)
		: ctx.env;
	const counted = new Proxy(ctx.db, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const countedMethods = property === "select" || property === "insert" || property === "update" || property === "delete" || property === "run" || property === "all" || property === "get" || property === "values" || property === "execute" || property === "batch";
			if (!countedMethods) return value.bind(target);
			return (...args: unknown[]) => {
				queries += 1;
				return value.apply(target, args);
			};
		},
	});

	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const finish = () => {
				if (stopped) return;
				stopped = true;
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				try {
					controller.close();
				} catch {
					// The client already went away.
				}
			};
			const enqueue = (text: string) => {
				if (stopped) return false;
				try {
					controller.enqueue(encoder.encode(text));
					return true;
				} catch {
					finish();
					return false;
				}
			};
			const flushHeaders = () => {
				if (stopped) return;
				try {
					controller.enqueue(new Uint8Array(0));
				} catch {
					finish();
				}
			};
			const emitChanges = (tokens: Map<string, string>, initial: boolean) => {
				const changed: Record<string, string> = {};
				for (const [type, token] of tokens) {
					if (initial || lastTypeStates.get(type) !== token) {
						changed[type] = token;
						lastTypeStates.set(type, token);
					}
				}
				if (Object.keys(changed).length === 0) return false;
				const ok = enqueue(`event: state\ndata: ${JSON.stringify({ "@type": "StateChange", changed: { [ctx.accountId]: changed } })}\n\n`);
				if (ok) elapsedSinceEvent = 0;
				if (closeAfter) finish();
				return ok;
			};
			const schedule = () => {
				if (stopped) return;
				timer = setTimeout(() => {
					void tick();
				}, EVENT_POLL_MS);
			};
			const tick = async () => {
				if (stopped) return;
				timer = null;
				elapsedSinceEvent += EVENT_POLL_MS;
				sinceFull += EVENT_POLL_MS;
				try {
					const tickContext = { ...ctx, env: countedEnv, db: counted, memo: undefined };
					const full = sinceFull >= EVENT_FULL_REFRESH_MS;
					let mailMoved = false;
					let areasMoved = false;
					if (mailRequested || areas.length > 0) {
						const probe = await probeAll(tickContext, ctx.db, mailRequested, mailboxIds, areas);
						mailMoved = mailRequested && probe.mailProbe !== lastMailProbe;
						areasMoved = areas.length > 0 && probe.areaSeqs !== null && !sameSeqs(probe.areaSeqs, lastAreaSeqs);
						lastMailProbe = probe.mailProbe;
						if (probe.areaSeqs !== null) lastAreaSeqs = probe.areaSeqs;
					}
					if (mailMoved || areasMoved || full) {
						if (full) sinceFull = 0;
						const recomputeMail = mailRequested && (mailMoved || full);
						if (recomputeMail) mailboxIds = [...(await listAccessibleMailboxIdSet(tickContext))];
						const recomputeAreas = areas.length > 0 && (areasMoved || full);
						const tokens = await recomputeStates(tickContext, recomputeMail ? mailTypes : null, recomputeAreas ? areas : null);
						if (stopped) return;
						if (tokens.size > 0) {
							emitChanges(tokens, false);
							if (stopped) return;
						}
					}
					if (!stopped && ping > 0 && elapsedSinceEvent >= ping * 1000) {
						if (enqueue(`event: ping\ndata: {"interval": ${ping}}\n\n`)) elapsedSinceEvent = 0;
					}
					if (queries >= EVENT_QUERY_BUDGET) {
						finish();
						return;
					}
					schedule();
				} catch (error) {
					console.error("JMAP event source failed", error);
					finish();
				}
			};

			try {
				const tickContext = { ...ctx, env: countedEnv, db: counted, memo: undefined };
				if (mailRequested) mailboxIds = [...(await listAccessibleMailboxIdSet(tickContext))];
				const probe = await probeAll(tickContext, ctx.db, mailRequested, mailboxIds, areas);
				lastMailProbe = probe.mailProbe;
				if (probe.areaSeqs !== null) lastAreaSeqs = probe.areaSeqs;
				const tokens = await recomputeStates(tickContext, mailRequested ? mailTypes : null, areas.length > 0 ? areas : null);
				if (stopped) return;
				if (tokens.size > 0) emitChanges(tokens, true);
				if (stopped) return;
				// With no requested types no event is ever sent; flush the response headers now even with ping=0.
				if (mailTypes.size === 0 && areas.length === 0) flushHeaders();
				elapsedSinceEvent = 0;
				sinceFull = 0;
				if (queries >= EVENT_QUERY_BUDGET) {
					finish();
					return;
				}
				schedule();
			} catch (error) {
				console.error("JMAP event source failed", error);
				finish();
			}
		},
		cancel() {
			stopped = true;
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
		},
	});
	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-store",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
			...corsHeaders(),
		},
	});
}
