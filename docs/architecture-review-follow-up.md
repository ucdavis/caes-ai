# Architecture review follow-up

Decisions from the review of alpha commit `9dceb26`, updated September 4, 2026. The session admission decision was revisited on December 9.
These dispositions supersede the original report's recommendations for this repair pass.

| Finding | Disposition |
| --- | --- |
| 1. Browser-owned approval continuation | Pinned for discussion; behavior unchanged at the owner's request. Approval is an interaction safeguard. The application still authorizes every write. There is no central-issued proposal receipt; session renewal can change a resumed call's idempotency identity. |
| 2. Database error disclosure | Unexpected HTTP failures use a versioned, generic error. Operational persistence failures log fixed codes, without raw database exceptions or SQL parameters. |
| 3. Full exception telemetry | Keep full provider/tool exceptions in the configured, trusted OTEL destination. Normal prompt/result capture stays disabled. Disable the engine's duplicate console exception logger. HTTP responses and operational error codes remain sanitized. |
| 4. Markdown external images | Pinned for discussion; behavior unchanged at the owner's request. Markdown images can cause browser requests to model-supplied image URLs. |
| 5. Provider retry replay | Commit the stream on observable output, including tool events. Thrown exceptions cannot restart a committed stream. Flush buffered start events once; disable nested OpenAI HTTP retries. |
| 6. Callback cancellation and shutdown | Propagate run cancellation to callbacks before dispatch and to reads in flight. Dispatched writes retain their timeout and finish independently of the browser connection. Record cancelled runs explicitly. Shutdown coordination remains deferred. |
| 7. Schema compiler lifetime | See the [session lifecycle](architecture.md#session-lifecycle) for schema ID isolation, authorization checks and validator reuse. |
| 8. Client tool validation | Validate arguments and results in the React package; validate client results and their arguments again on the central request boundary before model work. |
| 9. JWKS failure concurrency | Share refresh work, allow cached-key callbacks during refresh, back off for 30 seconds after failure/unknown-key refresh, bound refresh to two seconds and key age to one hour by default. Successful refresh replaces the full key set, including retirements. |
| 10. Concurrent session limits | See the [session admission decision and measurements](#session-admission). |
| 11. Concurrent migrations | Leave unchanged. The first deployment will use one central instance. |
| 12. Contract strictness | Define message, event and interrupt shapes, pin retained binding metadata to version 1, validate emitted events, and validate .NET receivers against the embedded contract. Shared positive and negative fixtures exercise both languages. |

## Cancellation: implemented propagation, deferred shutdown work

The tool-context signal passes through `dynamic-tools.ts` into `gateway.ts`.
Cancellation prevents every callback before dispatch, including when it arrives
during asynchronous token signing. Read callbacks combine the run signal with the
existing timeout. Once an approved write is dispatched, only its timeout can cancel
the HTTP request. The application can finish the write and return its result even
after the browser disconnects. Cancelling an HTTP request cannot roll back a mutation
the application has already committed.

Disconnected chat runs finish with `outcome: cancelled` and `run_cancelled`, including
when cancellation happens while the run record is being created. A cancelled callback
records `cancelled` and `tool_cancelled`. A dispatched write records its actual success
or failure independently; a timeout remains `tool_timeout`. Cancellation does not
trigger provider retries or a new callback attempt.

A shutdown deadline, active-run tracking, and a user-visible unknown mutation outcome
are separate, larger changes. They affect lifecycle and retry semantics across both
services. They remain deferred. This change adds no active-run registry, shutdown
deadline, tables, or mutation-outcome recovery flow.

<a name="session-limits-defer-strict-admission-until-it-is-required"></a>

## Session admission

The internal beta removed the global and per-application counts from session creation. Deployments can remove `CAES_AI_MAX_ACTIVE_SESSIONS` and `CAES_AI_MAX_SESSIONS_PER_APPLICATION`. [Issue #31](https://github.com/ucdavis/caes-ai/issues/31)

The alpha counted unexpired sessions before each insert. Its default thresholds were 1,000 sessions per application and 10,000 across the service. A session counted until expiry even if the user closed the tab immediately. One session could start multiple chat runs.

In the seven days ending at 17:00 UTC on December 9, 2026, the TEST database recorded 423 session opens and 2,107 chat runs under the old limits. Sixty-six sessions had no recorded run by the end of the window, and two runs lacked an end time. Both peaks came from Walter, with 80 unexpired sessions and five overlapping runs with known end times. The retained HTTP logs showed zero session-open 429s. The two matched session-open 503s came from application registry lookup failures during authentication, before either session count ran.

An isolated PostgreSQL 17 test opened 1,000 sessions from one application without sending a chat. Open 1,001 returned `429 session_limit_reached`. Removing the counts let that open return `201` and reduced a successful backend open from five SQL statements to three. With three concurrent opens and five scripted chat streams, the 95th-percentile pool checkout took less than 0.05 ms in both versions.

In a separate local contention test, the server exported 11 `pg-pool.connect` spans to a loopback OTLP receiver. With all ten clients checked out, the test queued an eleventh checkout and released a client after 175 ms. The receiver recorded 178.39 ms for that checkout. These local measurements leave TEST capacity undetermined.

The team operates both the central service and its applications. If one application's traffic delays another, use the [runtime measurements](../README.md#provider-reliability-and-telemetry) to decide whether to limit simultaneous chats per application.

## Verification

After the cancellation repair, the alpha verification command passed in an isolated source copy with the root demo-bootstrap
`pretest` hook removed. All reviewed source files were compared with that copy;
the check covered package builds and public declaration checks, TypeScript, ESLint,
migration consistency, .NET formatting and builds, and 209 tests: 78 protocol,
70 central server, 22 React, one Todo web, 22 SDK and 16 API integration tests.
The eleven new tests cover cancellation before signing, during signing, during reads
awaiting headers or body data, after an approved write starts, and while run persistence
is pending. They also check write timeouts after disconnect, both normal and exceptional
model cancellation, and ordinary successful completion. HTTP tests use local sockets
and scripted models. PostgreSQL tests used a disposable database with synthetic
credentials. React Doctor reported 100/100 in the earlier repair pass; this change does
not touch React. Live OpenAI/browser E2E and Azure deployment were not rerun.

The initial root check unexpectedly ran the demo bootstrap despite the supplied
lifecycle setting. It loaded the alpha `.env` and reported an update to the local
Todo registration. That bootstrap upserts registration settings and enables the
configured application/key. No environment values were printed. The command was
stopped and subsequent full checks used the isolated copy; no attempt was made to
restore unknown prior registration state. The alpha `.data` files were not inspected.
