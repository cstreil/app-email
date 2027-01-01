import type { JmapAreaAdapter, JmapAreaMethod } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { CAPABILITY_CALENDARS, CAPABILITY_CORE, CAPABILITY_LABELS, CAPABILITY_LABELS_DEPRECATED, CAPABILITY_MAIL, CAPABILITY_SERVER, CAPABILITY_SUBMISSION, LIMITS } from "./constants";
import { JmapError } from "./errors";
import { mailboxChanges, mailboxGet, mailboxQuery, mailboxSet } from "./mailboxes";
import { labelChanges, labelGet, labelQuery, labelSet } from "./labels-methods";
import { emailChanges, emailGet, emailImport, emailQuery, emailQueryChanges, emailSet, emailUnsupported, searchSnippetGet, threadChanges, threadGet } from "./emails";
import { emailSubmissionChanges, emailSubmissionGet, emailSubmissionQuery, emailSubmissionSet, identityChanges, identityGet, identitySet } from "./identities";
import { areaContext, loadJmapAreas } from "./areas";
import { buildSession } from "./session";
import { isArgumentObject, resolveCreatedIds, resolveReferences, responseMap, validateSetArguments } from "./request-utils";
import type { JmapContext, JmapInvocation, JmapMethodHandler, JmapRequest, JmapResponse } from "./types";

const MAIL_METHODS: Record<string, JmapMethodHandler> = {
	"Core/echo": async (_ctx, args) => args,
	"Mailbox/get": mailboxGet,
	"Mailbox/query": mailboxQuery,
	"Mailbox/changes": mailboxChanges,
	"Mailbox/queryChanges": async () => ({ type: "cannotCalculateChanges" }),
	"Mailbox/set": mailboxSet,
	"Label/get": labelGet,
	"Label/query": labelQuery,
	"Label/changes": labelChanges,
	"Label/set": labelSet,
	"Thread/get": threadGet,
	"Thread/changes": threadChanges,
	"Email/get": emailGet,
	"Email/query": emailQuery,
	"Email/changes": emailChanges,
	"Email/queryChanges": emailQueryChanges,
	"Email/set": emailSet,
	"Email/copy": emailUnsupported("Email/copy"),
	"Email/import": emailImport,
	"Email/parse": emailUnsupported("Email/parse"),
	"SearchSnippet/get": searchSnippetGet,
	"Identity/get": identityGet,
	"Identity/changes": identityChanges,
	"Identity/set": identitySet,
	"EmailSubmission/get": emailSubmissionGet,
	"EmailSubmission/query": emailSubmissionQuery,
	"EmailSubmission/changes": emailSubmissionChanges,
	"EmailSubmission/queryChanges": async () => ({ type: "cannotCalculateChanges" }),
	"EmailSubmission/set": emailSubmissionSet,
};

export const SUPPORTED_CAPABILITIES = new Set([CAPABILITY_CORE, CAPABILITY_SERVER, CAPABILITY_MAIL, CAPABILITY_SUBMISSION, CAPABILITY_LABELS, CAPABILITY_LABELS_DEPRECATED, CAPABILITY_CALENDARS]);

/** Every IETF JMAP capability lives in this namespace, including optional extensions. */
const JMAP_CAPABILITY_NAMESPACE = "urn:ietf:params:jmap:";

/** Requests slower than this are logged with the shape of each call, so expensive client patterns show up in the Worker logs. */
const SLOW_REQUEST_MS = 200;

/** Calls that cannot change mailboxes or move the state, so later calls may reuse what they looked up. */
const READ_ONLY_METHOD = /\/(get|query|changes|queryChanges)$|^Core\/echo$/;

/** What a call asked for, without ids, filters' values or content. */
function describeCall(name: string, args: Record<string, unknown>, ms: number) {
	const size = (value: unknown) => (Array.isArray(value) ? value.length : value === null || value === undefined ? undefined : typeof value === "object" ? "ref" : value);
	return {
		name,
		ms,
		ids: size(args.ids ?? args["#ids"]),
		properties: Array.isArray(args.properties) ? args.properties.length : undefined,
		bodyProperties: Array.isArray(args.bodyProperties) ? args.bodyProperties.length : undefined,
		fetchBodyValues: args.fetchTextBodyValues || args.fetchHTMLBodyValues || args.fetchAllBodyValues ? true : undefined,
		limit: typeof args.limit === "number" ? args.limit : undefined,
		position: typeof args.position === "number" ? args.position : undefined,
		filter: args.filter && typeof args.filter === "object" ? Object.keys(args.filter as object).join(",") : undefined,
		collapseThreads: args.collapseThreads === true ? true : undefined,
		sinceState: typeof args.sinceState === "string" ? true : undefined,
	};
}

type Dispatch = {
	areaByMethod: Map<string, { area: JmapAreaAdapter; handler: JmapAreaMethod }>;
};

const reportedCollisions = new Set<string>();

/** Merge every loaded area's methods. Mail wins on a collision; an area collision is reported and the first area wins. */
function buildDispatch(adapters: readonly JmapAreaAdapter[]): Dispatch {
	const areaByMethod: Dispatch["areaByMethod"] = new Map();
	for (const adapter of adapters) {
		let methods: Record<string, JmapAreaMethod>;
		try {
			methods = adapter.methods ?? {};
		} catch (error) {
			console.error(`JMAP area ${adapter.area} methods failed to load`, error);
			continue;
		}
		for (const [name, handler] of Object.entries(methods)) {
			if (Object.hasOwn(MAIL_METHODS, name)) {
				if (!reportedCollisions.has(name)) {
					reportedCollisions.add(name);
					console.error(`JMAP method collision: ${name} is a mail method; area ${adapter.area} is ignored`);
				}
				continue;
			}
			if (areaByMethod.has(name)) {
				if (!reportedCollisions.has(name)) {
					reportedCollisions.add(name);
					console.error(`JMAP method collision: ${name} is provided by more than one area; keeping ${areaByMethod.get(name)!.area.area}`);
				}
				continue;
			}
			areaByMethod.set(name, { area: adapter, handler });
		}
	}
	return { areaByMethod };
}

/** Drop rejected promise values so the next read-only call retries them. */
function dropRejectedMemo(memo: Record<string, unknown>): void {
	for (const [key, value] of Object.entries(memo)) {
		if (!value || typeof value !== "object" || typeof (value as PromiseLike<unknown>).then !== "function") continue;
		Promise.resolve(value).catch(() => {
			if (memo[key] === value) delete memo[key];
		});
	}
}

export async function processRequest(ctx: JmapContext, request: JmapRequest): Promise<JmapResponse> {
	const responses: JmapInvocation[] = [];
	ctx.using = request.using;
	ctx.createdIds = Object.assign(responseMap<string>(), ctx.createdIds, request.createdIds ?? {});
	const startedAt = Date.now();
	const calls: ReturnType<typeof describeCall>[] = [];
	const adapters = await loadJmapAreas(ctx);
	const dispatch = buildDispatch(adapters);
	const capabilities = new Map<JmapAreaAdapter, Promise<Record<string, unknown> | null>>();
	const resolvedCapabilities = new Map<JmapAreaAdapter, Record<string, unknown> | null>();
	const capabilityOf = (adapter: JmapAreaAdapter): Promise<Record<string, unknown> | null> => {
		let pending = capabilities.get(adapter);
		if (!pending) {
			pending = adapter.accountCapability(areaContext(ctx, adapter, null));
			capabilities.set(adapter, pending);
			void pending.then((value) => resolvedCapabilities.set(adapter, value), () => undefined);
		}
		return pending;
	};

	for (const [name, rawArgs, callId] of request.methodCalls) {
		const callStartedAt = Date.now();
		const readOnly = READ_ONLY_METHOD.test(name);
		if (!readOnly) ctx.memo = undefined;
		const mailHandler = Object.hasOwn(MAIL_METHODS, name) ? MAIL_METHODS[name] : undefined;
		const areaMethod = mailHandler ? undefined : dispatch.areaByMethod.get(name);
		if (!mailHandler && !areaMethod) {
			responses.push(["error", { type: "unknownMethod" }, callId]);
			continue;
		}
		try {
			const args = resolveCreatedIds(resolveReferences(rawArgs, responses), ctx.createdIds);
			if (args.accountId !== undefined && args.accountId !== ctx.accountId && name !== "Core/echo") {
				responses.push(["error", { type: "accountNotFound" }, callId]);
				continue;
			}
			if (name.endsWith("/set")) validateSetArguments(args);
			if (name.endsWith("/get") && Array.isArray(args.ids) && args.ids.length > LIMITS.maxObjectsInGet) {
				throw new JmapError("requestTooLarge");
			}
			let result: Awaited<ReturnType<JmapMethodHandler>>;
			if (mailHandler) {
				result = await mailHandler(readOnly ? ctx : { ...ctx, memo: null }, args);
			} else {
				const { area, handler } = areaMethod!;
				if (!(await capabilityOf(area))) {
					responses.push(["error", { type: "accountNotSupportedByMethod" }, callId]);
					continue;
				}
				let areaMemo: Record<string, unknown> | null = null;
				if (readOnly) {
					const memo = (ctx.memo ??= {});
					const memos = (memo.areas ??= {});
					areaMemo = (memos[area.area] ??= {});
				}
				const areaCtx = areaContext(ctx, area, areaMemo);
				try {
					if (readOnly && area.beforeRead) await area.beforeRead(areaCtx);
					result = await handler(areaCtx, args);
				} finally {
					if (areaMemo) dropRejectedMemo(areaMemo);
				}
			}
			calls.push(describeCall(name, args, Date.now() - callStartedAt));
			if ("type" in result && typeof result.type === "string" && !("accountId" in result) && !("list" in result)) {
				responses.push(["error", result, callId]);
				continue;
			}
			if (name.endsWith("/get") && Array.isArray(result.list) && result.list.length > LIMITS.maxObjectsInGet) {
				throw new JmapError("requestTooLarge");
			}
			const { __implicitEmailSet, ...clean } = result as Record<string, unknown> & { __implicitEmailSet?: unknown };
			responses.push([name, clean, callId]);
			// RFC 8621 §7.5: the implicit Email/set response follows the submission response with the same call id.
			if (name === "EmailSubmission/set" && isArgumentObject(__implicitEmailSet)) {
				responses.push(["Email/set", __implicitEmailSet, callId]);
			}
		} catch (error) {
			if (error instanceof JmapError) {
				responses.push(["error", error.toMethodError(), callId]);
			} else {
				console.error(`JMAP ${name} failed`, error);
			// error.message can embed SQL text with bound parameters; the client
			// only needs the logged detail, not the query.
			responses.push(["error", { type: "serverFail", description: "The method failed on the server" }, callId]);
			}
		}
	}

	if (request.methodCalls.some(([name]) => !READ_ONLY_METHOD.test(name))) ctx.memo = undefined;
	const stateStartedAt = Date.now();
	const state = await sessionState(ctx, adapters, resolvedCapabilities);
	const totalMs = Date.now() - startedAt;
	if (totalMs >= SLOW_REQUEST_MS) console.log("JMAP slow request", JSON.stringify({ totalMs, stateMs: Date.now() - stateStartedAt, calls }));
	return { methodResponses: responses, createdIds: Object.keys(ctx.createdIds).length ? { ...ctx.createdIds } : undefined, sessionState: state };
}

/** The RFC 8620 §2 Session state hash. No mail or area change-log query runs for it. */
export async function sessionState(
	ctx: JmapContext,
	adapters?: readonly JmapAreaAdapter[],
	knownCapabilities?: ReadonlyMap<JmapAreaAdapter, Record<string, unknown> | null>,
): Promise<string> {
	const areas = adapters ?? (await loadJmapAreas(ctx));
	const session = await buildSession(ctx, "", areas, knownCapabilities);
	return String(session.state);
}

export function validateRequest(body: unknown): JmapRequest {
	if (!isArgumentObject(body)) throw new JmapError("notRequest");
	const request = body as Partial<JmapRequest>;
	if (!Array.isArray(request.using) || !Array.isArray(request.methodCalls)) throw new JmapError("notRequest");
	for (const capability of request.using) {
		if (typeof capability !== "string") throw new JmapError("notRequest");
		const name = capability;
		// A client may list optional IETF extension capabilities on every request, even ones it never
		// calls into, and RFC 8620 §3.3 lets it do that. Ignoring an unimplemented extension only
		// pushes the failure to its method calls, which already answer `unknownMethod`. Capability
		// URNs from any other namespace are a real mismatch between the client and this server.
		if (SUPPORTED_CAPABILITIES.has(name) || name.startsWith(JMAP_CAPABILITY_NAMESPACE)) continue;
		throw new JmapError("unknownCapability", name);
	}
	if (request.methodCalls.length > LIMITS.maxCallsInRequest) throw new JmapError("limit", "Too many method calls", { limit: "maxCallsInRequest" });
	if (request.createdIds !== undefined && (!isArgumentObject(request.createdIds) || Object.values(request.createdIds).some((id) => typeof id !== "string"))) {
		throw new JmapError("notRequest");
	}
	for (const call of request.methodCalls) {
		if (!Array.isArray(call) || call.length !== 3 || typeof call[0] !== "string" || !isArgumentObject(call[1]) || typeof call[2] !== "string") throw new JmapError("notRequest");
	}
	return request as JmapRequest;
}
