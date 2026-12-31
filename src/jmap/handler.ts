import { sql } from "drizzle-orm";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { authenticateApiRequest, hasScope } from "@mailflare/plugin-sdk/host/lib/api/key-auth";
import { allowAppPasswordGuess, basicPassword } from "@mailflare/plugin-sdk/host/lib/auth/app-passwords";
import { LIMITS } from "./constants";
import { corsHeaders, JmapError, problemResponse } from "./errors";
import { readBlob, storeUpload } from "./blobs";
import { parsePingSeconds, tryDecodeURIComponent } from "./request-utils";
import { processRequest, sessionState, validateRequest } from "./processor";
import { buildSession, jmapOrigin } from "./session";
import { getEmailState } from "./state";
import { listAccessibleMailboxIdSet } from "./access";
import type { JmapContext } from "./types";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders() };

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
		return new Response(JSON.stringify(buildSession(ctx, await sessionState(ctx))), { headers: JSON_HEADERS });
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
		const blob = await readBlob(ctx, decodedBlobId);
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

/** `types` from the EventSource URL: a comma list or `*`; absent means the standard types, never the custom Label. */
function requestedEventTypes(raw: string | null): Set<EventType> {
	const all: EventType[] = ["Mailbox", "Email", "Thread", "Label"];
	if (raw === null || raw === "") return new Set(["Mailbox", "Email", "Thread"]);
	if (raw.trim() === "*") return new Set(all);
	const wanted = new Set<EventType>();
	for (const part of raw.split(",")) {
		const name = part.trim();
		if ((all as string[]).includes(name)) wanted.add(name as EventType);
	}
	return wanted;
}

function eventChangedMap(requested: Set<EventType>, state: string) {
	const changed: Record<string, string> = {};
	if (requested.has("Mailbox")) changed.Mailbox = state;
	if (requested.has("Email")) changed.Email = state;
	if (requested.has("Thread")) changed.Thread = state;
	if (requested.has("Label")) changed.Label = state;
	return changed;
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
	const chunks: string[][] = [];
	for (let offset = 0; offset < mailboxIds.length; offset += 5) chunks.push(mailboxIds.slice(offset, offset + 5));
	const results = await Promise.all(
		chunks.map((chunk) => ctx.db.all<{ seq: number | null }>(sql.join(chunk.map((id) => sql`SELECT (SELECT max(seq) FROM jmap_changes WHERE mailbox_id = ${id}) AS seq`), sql` UNION ALL `))),
	);
	return String(Math.max(0, ...results.flat().map((row) => row.seq ?? 0)));
}

/**
 * Server-sent events (RFC 8620 §7.3). Changes become visible within about two
 * seconds through the one-row change-log probe; `ping` sends keepalive events
 * on their own schedule (`0` sends none) and `closeafter=state` ends the
 * response after a state event. The Label type is only included when the
 * client asked for it (or `types=*`). Errors close the stream cleanly.
 */
function eventSource(ctx: JmapContext, url: URL): Response {
	const ping = parsePingSeconds(url.searchParams.get("ping"));
	const closeAfter = url.searchParams.get("closeafter") === "state";
	const requested = requestedEventTypes(url.searchParams.get("types"));
	const encoder = new TextEncoder();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;
	let mailboxIds: string[] = [];
	let lastProbe = "";
	let lastState = "";
	let elapsedSinceEvent = 0;
	let sinceFull = 0;
	let queries = 0;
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
			const emitState = (state: string) => {
				const types = eventChangedMap(requested, state);
				if (Object.keys(types).length === 0) return false;
				const changed = { [ctx.accountId]: types };
				const ok = enqueue(`event: state\ndata: ${JSON.stringify({ "@type": "StateChange", changed })}\n\n`);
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
					const tickContext = { ...ctx, db: counted, memo: undefined };
					const probe = requested.size > 0 && mailboxIds.length > 0 ? await probeChangeLog(tickContext, mailboxIds) : lastProbe;
					if (probe !== lastProbe || sinceFull >= EVENT_FULL_REFRESH_MS) {
						lastProbe = probe;
						sinceFull = 0;
						mailboxIds = [...(await listAccessibleMailboxIdSet(tickContext))];
						const state = await getEmailState(tickContext);
						if (stopped) return;
						if (state !== lastState) {
							lastState = state;
							emitState(state);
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
				const tickContext = { ...ctx, db: counted, memo: undefined };
				mailboxIds = [...(await listAccessibleMailboxIdSet(tickContext))];
				lastProbe = await probeChangeLog(tickContext, mailboxIds);
				lastState = await getEmailState(tickContext);
				if (stopped) return;
				emitState(lastState);
				if (stopped) return;
				// With only unknown `types` no event is ever sent; flush the response headers now even with ping=0.
				if (requested.size === 0) flushHeaders();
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
