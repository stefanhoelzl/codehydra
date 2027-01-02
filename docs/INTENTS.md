# CodeHydra Intent System

Concrete reference for the intent-based architecture. For conceptual overview and rules, see [ARCHITECTURE.md](ARCHITECTURE.md).

## Quick Navigation

| Section                                                           | Description                                                  |
| ----------------------------------------------------------------- | ------------------------------------------------------------ |
| [Infrastructure Types](#infrastructure-types)                     | Core TypeScript interfaces (Intent, Operation, Module, etc.) |
| [Capability-Based Hook Ordering](#capability-based-hook-ordering) | requires/provides mechanism for hook execution order         |
| [Idempotency](#idempotency)                                       | Duplicate dispatch prevention patterns                       |
| [IPC-to-Intent Mapping](#ipc-to-intent-mapping)                   | How IPC channels map to intents                              |
| [Operations Reference](#operations-reference)                     | All operations with hook points and module contributions     |
| [Domain Events](#domain-events)                                   | Event types, payloads, and flow                              |
| [Composition Root](#composition-root)                             | Bootstrap pattern in src/main.ts                             |
| [External System Access Rules](#external-system-access-rules)     | Required abstraction interfaces                              |
| [Platform Abstractions](#platform-abstractions)                   | FileSystemBoundary, NetworkLayer, ProcessRunner, Path, etc.  |
| [Shell and Platform Layers](#shell-and-platform-layers)           | Electron abstraction architecture                            |
| [Service Patterns](#service-patterns)                             | DI, WorkspaceLockHandler, the Windows helper                 |
| [Configuration](#configuration)                                   | Config service for user preferences and versions             |
| [Mock Factories Reference](#mock-factories-reference)             | All mock factories by interface                              |

**Related Documentation:**

- [ARCHITECTURE.md](ARCHITECTURE.md) - System overview, concepts, rules
- [PATTERNS.md](PATTERNS.md) - IPC, UI, CSS implementation patterns
- [AGENT_PROVIDERS.md](AGENT_PROVIDERS.md) - Agent provider interface, status tracking, MCP

---

## Infrastructure Types

### Intent and DomainEvent

Source: `src/intents/lib/types.ts`

```typescript
/**
 * Base intent type. Concrete intents extend this with specific type literal,
 * payload shape, and result type R.
 *
 * The R type parameter is phantom (not used structurally) -- it carries the
 * expected result type for type-safe dispatch via IntentResult.
 */
export interface Intent<R = unknown> {
  readonly type: string;
  readonly payload: unknown;
  /** Phantom type carrier for IntentResult -- never set at runtime. */
  readonly _brand?: R;
}

/**
 * Extract the result type from an intent type.
 * Uses conditional type inference to pull R from Intent<R>.
 */
export type IntentResult<I> = I extends Intent<infer R> ? R : never;

/**
 * Base domain event type. Fired after operations complete.
 * Concrete events extend this with specific type literal and payload shape.
 */
export interface DomainEvent {
  readonly type: string;
  readonly payload: unknown;
}
```

`Intent<R>` is the base type for all intents. The phantom type parameter `R` enables type-safe dispatch -- when you `await dispatch(intent)`, the return type is automatically inferred from the intent's `R`. `IntentResult<I>` is the utility type that extracts `R` from any intent type. `DomainEvent` is the base type for all domain events emitted by operations after completing their work.

### DispatchFn, HookContext, HookHandler, HookResult, and ResolvedHooks

Source: `src/intents/lib/operation.ts`

```typescript
/**
 * Dispatch function signature for nested intent dispatch.
 * Available in OperationContext for operations that need to trigger sub-intents.
 */
export type DispatchFn = <I extends Intent>(intent: I) => Promise<IntentResult<I>>;

/** Sentinel for requires: capability must exist, any value accepted. */
export const ANY_VALUE: unique symbol = Symbol("any-value");

/**
 * Base context passed to hook handlers.
 * Operations build extended contexts (with readonly fields) to pass data
 * between hook points. Each handler receives a frozen shallow copy.
 */
export interface HookContext {
  readonly intent: Intent;
  /** Accumulated capabilities from previously-executed handlers. Defaults to {}. */
  readonly capabilities?: Readonly<Record<string, unknown>>;
}

/**
 * A handler registered for a hook point.
 *
 * A handler returns a HookOutput: an optional `result` (lifted into collect()'s
 * results[]) and/or `provides` (capabilities merged into the running bag as plain
 * data). Returning void is shorthand for an empty output. Generic parameter T is the
 * unwrapped result type -- defaults to unknown so HookDeclarations accepts any result.
 */
export interface HookOutput<T = unknown> {
  /** Value contributed to collect()'s results[]. Omit / undefined / null for none. */
  readonly result?: T | null;
  /** Capabilities merged into the running bag after the handler completes. Plain data
   *  (no closure), so a remotely-executed handler can ship them across a wire.
   *  undefined-valued keys are skipped during the merge. */
  readonly provides?: Readonly<Record<string, unknown>>;
}

export interface HookHandler<T = unknown> {
  readonly handler: (ctx: HookContext) => Promise<HookOutput<T> | void>;
  /** Capabilities this handler requires before it can execute.
   *  Key = capability name. Value = required value, or ANY_VALUE for "must exist, any value". */
  readonly requires?: Readonly<Record<string, unknown>>;
}

/**
 * Result of collect() -- typed results from all handlers plus any collected errors.
 * All handlers always run regardless of earlier errors.
 */
export interface HookResult<T = unknown> {
  readonly results: readonly T[];
  readonly errors: readonly Error[];
  readonly capabilities: Readonly<Record<string, unknown>>;
}

/**
 * Resolved hooks for a specific operation.
 *
 * collect() provides isolated-context execution: each handler receives a frozen
 * clone of the input context. All handlers always run. Returns typed results + errors.
 */
export interface ResolvedHooks {
  collect<T = unknown>(hookPointId: string, ctx: HookContext): Promise<HookResult<T>>;
}
```

`DispatchFn` is the type signature for nested dispatch, available in `OperationContext`. `ANY_VALUE` is a sentinel symbol used in `requires` to mean "this capability must exist, but any value is accepted." `HookContext` is the base context passed to hook handlers -- operations extend it with additional readonly fields. `HookHandler<T>` declares a handler function plus optional capability requirements (`requires`); the handler returns a `HookOutput<T>` carrying its `result` and/or the capabilities it `provides` as plain data (the dispatcher merges them after the handler completes -- no closure). `HookResult<T>` collects all handler results, errors, and accumulated capabilities from a single `collect()` call. `ResolvedHooks` is the interface operations use to run hook points.

**Streaming handlers.** A handler may be an `async function*`: it yields progress frames (plain data) and returns its `HookOutput`. The dispatcher drains it and hands each frame to the `onYield` callback the operation passed to `collect(hookPoint, ctx, { onYield })` — host-side, never on the context. A hook point whose handlers stream declares the frame shape as `frames` in its `HookPointSchemas` (beside `input`, `result`, `provides`); the dispatcher validates every yielded frame against it before `onYield` sees it, and `onYield`'s parameter is typed from it (`FrameOf<S, K>`), so an operation never narrows a frame itself. A frame that fails the schema becomes that handler's collected error and stops draining it. Today: `app:setup` `binary`/`extensions` (`setup:progress` payloads), `project:open` `resolve` (`cloneProgressFrameSchema`), `workspace:delete` `pre-delete` (`preDeleteStartedFrameSchema`).

### OperationContext and Operation

Source: `src/intents/lib/operation.ts`

```typescript
/**
 * Context injected into operations by the dispatcher.
 */
export interface OperationContext<I extends Intent = Intent> {
  readonly intent: I;
  readonly dispatch: DispatchFn;
  readonly emit: (event: DomainEvent) => void;
  readonly hooks: ResolvedHooks;
  readonly causation: readonly string[];
  /** Name the workspace (or project) this dispatch acts on, for its log scope. */
  readonly setLogTarget: (target: LogTarget) => void;
}

/**
 * An operation that handles a specific intent type.
 * Operations orchestrate hooks and emit domain events.
 * They never call providers directly -- hook handlers do the actual work.
 */
export interface Operation<I extends Intent = Intent, R = void> {
  readonly id: string;
  execute(ctx: OperationContext<I>): Promise<R>;
}
```

`OperationContext<I>` provides everything an operation needs: the typed intent, a dispatch function for sub-intents, an emit function for domain events, resolved hooks for running hook points, the causation chain for tracing, and `setLogTarget` — how a resolve step (`workspace:resolve`, `project:resolve`, `workspace:open`) names the target for the log scope, on its own dispatch and the one that asked (see [Log scope](#log-scope)). `Operation<I, R>` is the interface all operations implement -- `id` identifies the operation for hook registration, and `execute()` contains the orchestration logic.

### HookDeclarations, EventDeclarations, and IntentModule

Source: `src/intents/lib/module.ts`

```typescript
/**
 * Hook declarations: operationId -> hookPointId -> HookHandler.
 * Each module contributes handlers to specific hook points on specific operations.
 */
export type HookDeclarations = Readonly<Record<string, Readonly<Record<string, HookHandler>>>>;

/**
 * Event declarations: eventType -> { handler, requires? }.
 * Each module subscribes to domain events by type.
 */
export interface EventHandler {
  readonly handler: (event: DomainEvent) => Promise<void>;
  readonly requires?: Readonly<Record<string, unknown>>;
}
export type EventDeclarations = Readonly<Record<string, EventHandler>>;

/**
 * A module that contributes hooks and/or event subscriptions to the intent system.
 * Modules are registered at bootstrap via dispatcher.registerModule().
 */
export interface IntentModule {
  /** Human-readable module name for logging and diagnostics. */
  readonly name: string;
  /** Capabilities every handler in this module requires (merged into each handler's). */
  readonly requires?: Readonly<Record<string, unknown>>;
  /** Hook contributions: operationId -> hookPointId -> HookHandler */
  readonly hooks?: HookDeclarations;
  /** Event subscriptions: eventType -> handler */
  readonly events?: EventDeclarations;
  /** Interceptors to add to the dispatcher pipeline */
  readonly interceptors?: readonly IntentInterceptor[];
}
```

`HookDeclarations` maps `operationId -> hookPointId -> HookHandler`, declaring which hook points a module contributes to. `EventDeclarations` maps `eventType -> handler`, declaring which domain events a module subscribes to. `IntentModule` is the primary registration unit -- modules declare their hooks, events, and interceptors declaratively, and the dispatcher wires everything at bootstrap.

These are the **erased** shapes the dispatcher holds (one registry serves every operation, so a handler takes a bare `HookContext` / `DomainEvent`). A module never writes them directly — it declares its handlers through the typed helpers below.

### Writing a module: defineHooks and defineEvents

Source: `src/intents/declarations.ts` (app-specific maps and helpers), `src/intents/lib/module.ts` (the generic typed views)

`declarations.ts` lists every operation the app registers (`Operations`: operation id + its `schemas` bundle) and derives three maps from it: `OperationSchemaMap` (operation id → schemas), `DomainEventMap` (event type → event, from every bundle's `events`) and `IntentMap` (intent type → intent). The helpers are identities at runtime; they exist so the compiler reads the schemas:

```typescript
return {
  name: "workspace-lifecycle",
  hooks: defineHooks({
    [DELETE_WORKSPACE_OPERATION_ID]: {
      shutdown: {
        // ctx: the hook point's `input` enrichment + the operation's own intent
        handler: async (ctx): Promise<HookOutput<ShutdownHookResult>> => {
          claim(ctx.workspaceRef, ctx.intent.payload.removeWorktree ? "delete" : "close");
          return { result: {} };
        },
      },
    },
  }),
  events: defineEvents({
    [EVENT_WORKSPACE_DELETED]: {
      handler: async (event) => release(event.payload.workspaceRef), // event: WorkspaceDeletedEvent
    },
  }),
};
```

- **Hook handlers** receive `HandlerInputOf<S, K>`: `InputOf<S, K>` (what the operation adds at that hook point) with `intent` narrowed to `IntentOf<S>` — sound because every hook point's `input` schema re-affirms the operation's payload (`hookCtxSchema`) and the dispatcher validates each context against it. They must return that hook point's `HookResultOf<S, K>` and yield its `FrameOf<S, K>`. `requires` is declared beside the handler as before.
- **Event handlers** receive `DomainEventMap[type]`.
- An unknown operation id, hook point or event type, a handler written against another hook point's context, or a wrong result fails to compile (`src/intents/declarations.test.ts`). No `ctx as XHookInput`, `ctx.intent as XIntent` or `(event as XEvent).payload` casts.

For a handler or a group of handlers built apart from the module's `defineHooks` / `defineEvents` call (a named function, a shared factory, a part spread in later), name its type instead:

| Type / helper                                  | For                                                                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `HookInput<typeof X_OPERATION_ID, "hp">`       | The `ctx` parameter of a named handler function                                                            |
| `HookHandlerOf<typeof X_OPERATION_ID, "hp">`   | A `{ handler, requires }` built by a factory (`createReleaseSweepHandlers`)                                |
| `HooksOf<typeof X_OPERATION_ID>`               | One operation's hook points (`startup.appStartHooks`, `bindHookPoints`)                                    |
| `AppHookDeclarations` / `AppEventDeclarations` | A part spread into a module's `defineHooks` / `defineEvents` (`createNotificationHooks`, `startup.events`) |
| `EventFor<typeof EVENT_X>`                     | The `event` parameter of a named event handler                                                             |
| `subscribe(dispatcher, EVENT_X, handler)`      | `dispatcher.subscribe` with the handler typed by its event                                                 |
| `isIntent(intent, INTENT_X)`                   | Narrowing in an interceptor, which sees every dispatch                                                     |

`hooksFor(schemas, hooks)` in `lib/module.ts` does the same for an operation outside the map (a test operation). **A new operation** gets an entry in `Operations`; until it has one, a module cannot declare a handler on it.

### IntentHandle, IntentInterceptor, and IDispatcher

Source: `src/intents/lib/dispatcher.ts`

```typescript
/**
 * Deferred-based thenable returned by dispatch().
 *
 * - `await handle` -- waits for the full operation result (thenable via .then())
 * - `await handle.accepted` -- resolves after interceptors: true if accepted, false if cancelled
 *
 * Backwards compatible: existing `await dispatch(intent)` unwraps via .then().
 */
export class IntentHandle<T> implements PromiseLike<T> {
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;

  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2>;

  get accepted(): Promise<boolean>;
  signalAccepted(value: boolean): void;
}

/** What an interceptor knows about the dispatch it runs in, besides the intent. */
export interface InterceptContext {
  readonly origin: DispatchOrigin | undefined; // own or inherited; see Log scope → Origin
}

/**
 * Pre-operation policy that can modify or cancel an intent.
 * Returning null from before() cancels the intent.
 */
export interface IntentInterceptor {
  readonly id: string;
  before(intent: Intent, context: InterceptContext): Promise<Intent | null>;
}

/**
 * Dispatcher interface for dispatching intents and subscribing to domain events.
 */
export interface IDispatcher {
  dispatch<I extends Intent>(intent: I, options?: DispatchOptions): IntentHandle<IntentResult<I>>;
  /** Every dispatch `fn` starts carries `options` (a dispatch's own still win). */
  withOrigin<T>(options: DispatchOptions, fn: () => T): T;
  subscribe(eventType: string, handler: EventHandler): () => void;
  addInterceptor(interceptor: IntentInterceptor): void;
  registerModule(module: IntentModule): void;
}
```

`IntentHandle<T>` is a deferred-based thenable that supports two-phase awaiting: `await handle` waits for the full result, while `await handle.accepted` resolves immediately after interceptors pass/reject the intent. `IntentInterceptor` is a pre-operation policy that can modify or cancel intents -- returning `null` from `before()` cancels the intent. Interceptors run in registration order. `IDispatcher` is the main entry point for the intent system, supporting dispatch, event subscription, interceptor registration, and module registration.

### Log scope

Every line any logger writes while a dispatch runs carries that dispatch's **log scope** (`LogScope`, read from the logging service's `LogScopeStore`): a per-dispatch `trace` id, the `intent`, the target `project`/`ws`, the `origin`, the API `caller`/`api`, and — while a hook handler runs — its `module` and `hook` (`event:<type>` for an event handler). The dispatcher is its only writer:

- **Trace.** One short hex id per dispatch. A nested dispatch gets its own; its `dispatch` line names the parent's (`parent=`) next to `causation=`, so the tree can be walked from the log.
- **Target.** Set by `ctx.setLogTarget` at the resolve step, on the dispatch and on the one that requested it; a target with a path also names that path in the logging store's index, which is how `logger.scoped({ path })` lines anywhere — in a dispatch or not — show the workspace by name. The first target a dispatch names wins (an inherited one is replaced once; a project-only one may still gain its workspace), so a switch A→B shows B only in the switch it dispatches. Lines before resolution carry none — the `completed` line does.
- **Origin.** `DispatchOptions` (`origin`, `caller`, `api`) are given by the entry point: `dispatch(intent, { origin })`, or `withOrigin(options, fn)` where the dispatches are spread over code the entry point does not own — the presenter's `ui:event` intake (`ui`), the plugin server's per-connection socket middleware (`cli`/`mcp`/`sidekick` + `caller` + `api`), an auto-workspace poll cycle. Nested dispatches inherit them; `caller` and `api` are logged on the dispatch line where they enter the tree. The origin is also policy, not only logging: interceptors receive it (`InterceptContext`), and the presenter's `keep-edited-creation-form` lets a `workspace:switch` leave an edited New workspace form only from `ui`, `shortcut` or `notification`. An entry point acting on a user's behalf must therefore name its origin; one that names none counts as not the user.

The scope follows every callback created inside a dispatch — including long-lived ones (a server's output, a timer), by design. Rendering is the logger's: see ARCHITECTURE.md (Logging System).

---

## Capability-Based Hook Ordering

Hooks are unordered by default. When execution order matters, a handler declares the capabilities it `requires` (a static field) and returns the capabilities it `provides` (in its `HookOutput`). The `collect()` function topologically sorts handlers based on these declarations, running providers before consumers. Registration order is not part of the contract: every dependency between two handlers on a hook point is a capability, never the order modules are registered in `main.ts`.

A hook point's handlers -- and an event's -- run concurrently and eagerly: every handler whose `requires` are met starts at once, and each completion re-checks the ones still waiting. A handler sees the capabilities provided before it started. A hook point with a single handler runs it directly, with no extra microtask hops.

An unsatisfied requirement **skips** its handler silently. A provider whose dependents must run therefore provides on every path, failures included -- e.g. the api-server's `agent-stopped` (`CAPABILITY_AGENT_STOPPED`, delete `shutdown`), the lifecycle module's `workspace-claimed` (delete/hibernate `shutdown`, which the agent resolver and the api-server's terminal close require), and terminal-focus's `modal-recorded` (vscode:modal-changed, before the agents re-report status).

Each `HookHandler` has two fields; capabilities are returned, not declared via a closure:

| Field      | Type                                                   | Purpose                                            |
| ---------- | ------------------------------------------------------ | -------------------------------------------------- |
| `handler`  | `(ctx: HookContext) => Promise<HookOutput<T> \| void>` | The hook logic; returns `result` and/or `provides` |
| `requires` | `Record<string, unknown>`                              | Capabilities this handler needs before it can run  |

A handler advertises capabilities by returning `{ provides: { … } }` (optionally alongside `result`). The dispatcher merges that returned data into the running bag after the handler completes -- there is no host-side `provides` closure, so a handler that runs remotely can ship its capabilities across a wire as plain data. Keys whose value is `undefined` are skipped during the merge, so a capability is only "present" when it carries a defined value.

The `ANY_VALUE` sentinel (exported from `operation.ts`) matches any value for a required capability -- it means "this capability must exist, but I do not care about its value."

**Example**: In the `app:start` operation's `start` hook point, the IDE server module's start handler returns `{ provides: { ideServerPort } }` after starting the IDE server. The presentation module requires `{ ideServerPort: ANY_VALUE }` so it runs after the port is known.

Capabilities accumulate across handlers within a single `collect()` call and are available on `HookResult.capabilities` for the operation to inspect.

### Capability vs. result: when to use which

A `HookOutput` has two channels — `result` (accumulated into `results[]` for the **operation** to read after the wave) and `provides` (merged into the capability bag for **sibling handlers** to read during the wave). They are not interchangeable, and the choice follows one rule:

> **A value is a capability if and only if a sibling handler `requires` it** (i.e. it exists to order handlers). Everything the operation consumes but no sibling requires is a **`result`**.

Capabilities exist for ordering; results carry data out to the operation. Emitting a value as a capability that nothing requires couples the operation to the capability bag for no ordering benefit, and — because capabilities are keyed while results are positional — hides that the value is really operation output. (Example: `workspaceUrl` and `agentType` in `workspace:open` are read only by the operation, so they are results, not capabilities.)

**Rider (multiple result-producers):** results are an array in no particular order -- the operation must not depend on which handler's result comes first or last. If more than one handler on a hook point returns a result, the operation cannot pick one by key — type the result as a discriminated union (`collect<T>` with a discriminant), or keep the value keyed as a capability. When a single handler produces the result, `results[0]` is unambiguous.

**Federation note:** this keeps the wire clean — `result` and `provides` are both plain data on the returned `HookOutput`, and `requires` is evaluated host-side by the single dispatcher (the `ANY_VALUE` symbol never crosses the wire). See `planning/REMOTE_WORKSPACES_FEDERATION.md`.

---

## Hook Result Policies

Source: `src/intents/lib/hook-helpers.ts`, `src/intents/lib/workspace-operation.ts`

Operations apply a small set of shared policies to `collect()` results. `results[]` carries no order, so every fold is single-writer: a field (or record entry) two handlers provide has no winner and throws. Aggregates that do not depend on order -- an OR (`isDirty`, `alreadyOpen`), a max, a concatenated list -- are the exception. Use these helpers instead of hand-rolling the loops:

| Helper                 | Policy                                                                                                                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `throwHookErrors`      | Standard guard for fatal hook points: a lone error is rethrown raw (its message reaches IPC/MCP callers), multiple errors aggregate in an `AggregateError` with the given label    |
| `onlyDefined`          | Single-writer extraction of one field across handler results; throws if two handlers define it (`null` is a valid value; only `undefined` means "not provided")                    |
| `mergeRecords`         | Merges a record-valued field (an env, a metadata map) across handler results; throws on an entry two handlers set                                                                  |
| `requireResult`        | Throws the given message when a required hook result is missing                                                                                                                    |
| `mergeHookResults`     | Conflict-throwing field merge — handlers contribute disjoint field subsets; the same field from two handlers is an error (used by open-workspace, get-project-bases)               |
| `collectErrorMessages` | Folds thrown handler errors plus per-result `error` strings into one message list for best-effort pipelines that report via progress events instead of throwing (delete-workspace) |

Best-effort hook points (app-shutdown `stop`/`handoff`/`quit`, app-resume `resume`, hibernate/wake teardown, switch-workspace auto-select) intentionally ignore or collect errors — that is documented in each operation header, not a missing guard.

### Resolving a workspace

Every operation that acts on a workspace turns its ref into the workspace through `resolveWorkspaceIdentity(dispatch, workspaceRef, options?)` (`src/intents/lib/workspace-identity.ts`), never by dispatching `workspace:resolve` / `project:resolve` by hand. It dispatches `workspace:resolve` (path, project ref/path, name, the type's description — `subtitle`, `subtitleIcon`, `details` —, metadata, `active`, `closing`) and then `project:resolve` for the project's `projectId` and `projectName`; `{ withProject: false }` skips the second dispatch for an operation that needs only the workspace (agent-lifecycle, agent-hold-busy, agent-notice-seen, vscode-modal-changed, send-agent-message, show-notification, get-workspace-status). A ref no open workspace has makes it throw.

### WorkspaceHookOperation

Workspace-scoped operations that run a single hook point share one skeleton, built on `resolveWorkspaceIdentity`: resolve the workspace → collect hook → `throwHookErrors` → extract result → optionally emit a domain event. `WorkspaceHookOperation` (in `src/intents/lib/workspace-operation.ts`) implements it; concrete operations subclass with a spec:

```typescript
export class GetMetadataOperation extends WorkspaceHookOperation<typeof schemas> {
  readonly schemas = schemas;

  constructor() {
    super(GET_METADATA_OPERATION_ID, {
      hookPoint: "get",
      buildInput: (intent, target) => ({ intent, ...target }),
      errorLabel: "get-metadata get hooks failed",
      extract: (results) =>
        requireResult(
          onlyDefined(results, "metadata", "workspace:get-metadata get"),
          "Get metadata hook did not provide metadata result"
        ),
    });
  }
}
```

Spec option `onSuccess` builds a domain event from `{ intent, identity, result }`; an operation that declares it resolves the workspace together with its project (every workspace event carries the project's id), one that does not resolves it with `withProject: false`. Subclasses: get-agent-session, get-metadata, restart-agent, set-metadata, vscode-command, vscode-show-message.

---

## Idempotency

Source: `src/intents/lib/idempotency-module.ts`

The idempotency module prevents duplicate intent dispatches using a single interceptor that covers multiple rules.

### IdempotencyRule Interface

```typescript
export interface IdempotencyRule {
  /** Intent type this rule applies to. */
  readonly intentType: string;
  /** Extract a tracking key from the intent payload. Omit for singleton (boolean flag).
   *  Return undefined to skip the rule for this payload. */
  readonly getKey?: (payload: unknown) => string | undefined;
  /** Domain event type(s) that reset tracking state.
   *  Uses getKey on event payload for per-key reset. */
  readonly resetOn?: string | readonly string[];
  /** Return true to bypass the idempotency block (intent still gets tracked). */
  readonly isForced?: (intent: Intent) => boolean;
  /** Per-key only: hold a duplicate until the key is released, then let it through. */
  readonly wait?: boolean;
}
```

### Modes

| Mode                     | Configuration                     | Behavior                                                             |
| ------------------------ | --------------------------------- | -------------------------------------------------------------------- |
| **Singleton**            | No `getKey`, no `resetOn`         | Blocks after first dispatch. Never resets.                           |
| **Singleton with reset** | No `getKey`, with `resetOn`       | Blocks after first dispatch. Resets when the specified event fires.  |
| **Per-key**              | With `getKey`, optional `resetOn` | Tracks by key extracted from payload. Each key blocks independently. |
| **Per-key, waiting**     | With `getKey`, `resetOn`, `wait`  | Like per-key, but a duplicate waits for the key instead of blocking. |

### createIdempotencyModule Factory

```typescript
export function createIdempotencyModule(rules: readonly IdempotencyRule[]): IntentModule;
```

Returns a single `IntentModule` with:

- One interceptor (id: `"idempotency"`, order: `0`) covering all rules
- Event handlers for each unique `resetOn` value that clear the tracking state

The interceptor runs before any operation. For each dispatched intent, it looks up the matching rule by intent type:

- **No rule found**: passes through (returns the intent unchanged)
- **Singleton**: blocks if the flag is already set; otherwise sets the flag and passes through
- **Per-key**: extracts a key via `getKey()`; blocks if that key is already tracked; otherwise tracks it and passes through
- **Force bypass**: if `isForced(intent)` returns true, the intent passes through even if already tracked (but the key is still recorded)
- **Wait**: a duplicate of a `wait` rule is held (not blocked) until a reset event releases the key, which is handed straight to it; several run one at a time, in arrival order. A blocked dispatch resolves to `undefined`, which a caller that needs the result reads as failure — `project:open` waits so a `ch ws create --project <path>` racing app:ready's startup open of the same project gets the project. Every exit of the operation must emit a reset event (`project:open` emits `project:open-failed` for a cancel too), or its duplicates wait forever

### Usage in Composition Root

From `src/main.ts`:

```typescript
const idempotencyModule = createIdempotencyModule([
  // Singleton: app:shutdown runs at most once
  { intentType: INTENT_APP_SHUTDOWN },

  // Singleton with reset: setup blocks re-dispatch until setup error resets it
  { intentType: INTENT_SETUP, resetOn: EVENT_SETUP_ERROR },

  // Per-key: workspace:delete keyed by workspaceRef, with force bypass
  {
    intentType: INTENT_DELETE_WORKSPACE,
    getKey: (p) => {
      const { workspaceRef } = p as DeleteWorkspacePayload;
      return workspaceRef;
    },
    resetOn: [EVENT_WORKSPACE_DELETED, EVENT_WORKSPACE_DELETE_FAILED],
    isForced: (intent) => (intent as DeleteWorkspaceIntent).payload.force,
  },

  // Per-key, waiting: project:open keyed by path or git URL
  {
    intentType: INTENT_OPEN_PROJECT,
    getKey: (p) => {
      const payload = p as OpenProjectPayload;
      if (payload.path) return payload.path.toString();
      if (payload.git) return expandGitUrl(payload.git);
      return undefined; // select-folder case: no dedup
    },
    resetOn: [EVENT_PROJECT_OPENED, EVENT_PROJECT_OPEN_FAILED],
    wait: true,
  },
]);
```

---

## UI-event-to-Intent Mapping

There are no per-feature IPC channels. The renderer emits fire-and-forget
`ui:events` on the single `api:ui:event` channel; the **presenter**
(`PresentationModule`) zod-validates each, resolves its opaque snapshot identity
(row `key`, `projectId`, `dialogId`) against its own model, and dispatches the
matching intent — with `interactive: true` for flows that may park on a
confirmation dialog:

| `ui:event` kind       | Intent Type           | Operation                   |
| --------------------- | --------------------- | --------------------------- |
| `switch-workspace`    | `workspace:switch`    | SwitchWorkspaceOperation    |
| `remove-workspace`    | `workspace:delete`    | DeleteWorkspaceOperation    |
| `close-project`       | `project:close`       | CloseProjectOperation       |
| `wake-workspace`      | `workspace:wake`      | WakeWorkspaceOperation      |
| `hibernate-workspace` | `workspace:hibernate` | HibernateWorkspaceOperation |

Creation-form submit (`workspace:open`) and the startup gestures
(`agent-selected` / `setup-retry` / `setup-quit`) are routed by their owning
modules. Dialog/notification interactions (`dialog-action` / `dialog-change` /
`dialog-dismiss` / `notification-event`) and `log` are other `ui:event` kinds the
presenter routes internally, not to intents. Non-IPC consumers (MCP Server,
CodeHydra API) dispatch intents directly through the Dispatcher.

---

## Operations Reference

All operations use the intent dispatcher. Intents are dispatched through operations that run hook points, with hook modules contributing behavior. This pattern decouples orchestration from implementation.

| Operation               | Intent Type                  | Hook Points                                                                                                                                          | Domain Events                                                                             |
| ----------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `set-metadata`          | `workspace:set-metadata`     | `set`                                                                                                                                                | `workspace:metadata-changed`                                                              |
| `get-metadata`          | `workspace:get-metadata`     | `get`                                                                                                                                                | --                                                                                        |
| `get-workspace-status`  | `workspace:get-status`       | `get`                                                                                                                                                | --                                                                                        |
| `get-agent-session`     | `agent:get-session`          | `get`                                                                                                                                                | --                                                                                        |
| `restart-agent`         | `agent:restart`              | `restart`                                                                                                                                            | `agent:restarted`                                                                         |
| `agent-lifecycle`       | `agent:lifecycle`            | `lifecycle`                                                                                                                                          | --                                                                                        |
| `agent-hold-busy`       | `agent:hold-busy`            | `hold`                                                                                                                                               | --                                                                                        |
| `agent-notice-seen`     | `agent:notice-seen`          | `seen`                                                                                                                                               | --                                                                                        |
| `update-agent-status`   | `agent:update-status`        | --                                                                                                                                                   | `agent:status-updated`                                                                    |
| `get-active-workspace`  | `ui:get-active-workspace`    | `get`                                                                                                                                                | --                                                                                        |
| `vscode-command`        | `vscode:command`             | `execute`                                                                                                                                            | --                                                                                        |
| `vscode-show-message`   | `vscode:show-message`        | `show`                                                                                                                                               | --                                                                                        |
| `vscode-cancel-message` | `vscode:cancel-message`      | `cancel`                                                                                                                                             | --                                                                                        |
| `show-notification`     | `notification:show`          | `show`                                                                                                                                               | --                                                                                        |
| `close-notification`    | `notification:close`         | `close`                                                                                                                                              | --                                                                                        |
| `resolve-workspace`     | `workspace:resolve`          | `resolve` (identity, by ref or path), `state` (active, closing)                                                                                      | --                                                                                        |
| `resolve-project`       | `project:resolve`            | `resolve`                                                                                                                                            | --                                                                                        |
| `open-workspace`        | `workspace:open`             | `create`, `provision`, `prepare`, `setup`, `finalize`, `show`                                                                                        | `workspace:loading`, `workspace:created`, `workspace:create-failed`, `workspace:prepared` |
| `delete-workspace`      | `workspace:delete`           | `confirm`, `preflight`, `shutdown`, `pre-delete`, `release`, `flush`, `delete`, `detect`                                                             | `workspace:deleted`, `workspace:delete-failed`, `workspace:deletion-progress`             |
| `hibernate-workspace`   | `workspace:hibernate`        | `prepare-capture`, `capture`, `cleanup-capture`, `mark`, `shutdown`, `release`                                                                       | `workspace:hibernated`, `workspace:hibernate-failed`                                      |
| `wake-workspace`        | `workspace:wake`             | `unmark`, `cleanup`                                                                                                                                  | `workspace:woken`, `workspace:wake-failed`                                                |
| `switch-workspace`      | `workspace:switch`           | `activate`, `find-candidates`, `select-next`                                                                                                         | `workspace:switched`                                                                      |
| `open-project`          | `project:open`               | `select-folder`, `prepare`, `resolve`, `register`, `discover`, `backfill`                                                                            | `clone:progress`, `project:opened`, `project:open-failed`                                 |
| `close-project`         | `project:close`              | `resolve`, `close`                                                                                                                                   | `project:closed`, `workspace:switched(null)`                                              |
| `list-projects`         | `project:list`               | `list-projects`, `list-workspaces`                                                                                                                   | --                                                                                        |
| `get-option-choices`    | `project:get-option-choices` | `list`                                                                                                                                               | `option-choices:updated`                                                                  |
| `refresh-project`       | `project:refresh`            | `refresh`                                                                                                                                            | --                                                                                        |
| `list-add-actions`      | `project:list-add-actions`   | `list`                                                                                                                                               | --                                                                                        |
| `add-project`           | `project:add`                | `run`                                                                                                                                                | --                                                                                        |
| `app-start`             | `app:start`                  | `before-ready`, `init`, `show-ui`, `migrations`, `register-agents`, `agent-selection`, `save-agent`, `check-deps`, `register-project-types`, `start` | --                                                                                        |
| `app-ready`             | `app:ready`                  | `available-agents`, `load-projects`, then per saved project `restore`                                                                                | `app:started`                                                                             |
| `app-shutdown`          | `app:shutdown`               | `drain`, `stop`, `handoff`, `quit`                                                                                                                   | --                                                                                        |
| `poll-tick`             | `poll:tick`                  | `collect`, then per job `run`, `result`, `report`                                                                                                    | --                                                                                        |
| `setup`                 | `app:setup`                  | `show-ui`, `binary`, `extensions`, `hide-ui`                                                                                                         | `setup:progress`, `setup:error`                                                           |
| `app-resume`            | `app:resume`                 | `resume`                                                                                                                                             | `app:resumed`                                                                             |
| `shortcut-key`          | `shortcut:key`               | --                                                                                                                                                   | `shortcut:key-pressed`                                                                    |
| `submit-bug-report`     | `bug-report:submit`          | --                                                                                                                                                   | `bug-report:submitted`                                                                    |

The presenter (`PresentationModule`) maps renderer `ui:events` to these intents. Domain events (e.g., `workspace:created`) are subscribed to by event handlers in modules — the presenter folds them into the `UiState` snapshot, while others (BadgeModule, WindowTitleModule) react internally (taskbar badge, window title).

`poll:tick` is the one periodic script pipeline. The poll module dispatches it on its chained timer (`poll.interval`, first on `app:started`); in `collect` each owner returns the jobs it wants run (a plain-data `PollJob`: script, shell, cwd, stdin, env, log dir, how a failure is announced), and every job then runs concurrently through `run` (the poll module: the shared `ScriptRunner`, `poll.timeout`), `result` (the owner reads stdout and acts, returning the errors a person must hear; every handler sees every job and answers only for its own `owner`, failed runs included) and `report` (the poll module writes the run log and records or clears the failure, deduplicated per message). Owners today: the plugin module (automations) and the wakeup module (wakeup scripts). A new periodic script needs a `collect` and a `result` handler, nothing else.

The `show-notification` / `close-notification` operations are the only way anything raises a CodeHydra **sidebar** card (distinct from `vscode:show-message`, which is a toast or a question inside a workspace's editor). In-process producers dispatch them (through `notify()` / `NotificationCard` in `src/modules/presentation/notification-card.ts`, which only order a producer's own dispatches), and the registry exposes them as `notification.show` / `notification.close`. The presenter handles both hooks over its `NotificationManager`:

- **show**: without `id`, opens a card or joins the open card with the same text _and_ attached workspace (one more hold, a repeat count), returning `{ id }`; with `id`, replaces that card's content, or returns `{ missing: true }` when it is not open (the user dismissed it) — an answer rather than a thrown error, because the dispatcher logs every failed intent as an app error; the registry entry turns it into `not-found` (exit 6). With `wait`, blocks and returns `{ choice }`: the clicked button's id, or null on dismiss, `timeoutMs`, the attached workspace's `workspace:deleted`, or a released waiter. A choice or dismiss closes the card and answers every waiter on it — except a button marked `keepOpen` (in-process producers only; the registry's surfaces build no such button), whose click answers every waiter and leaves the card up, so the producer waits on it again; a waiter that times out or is released gives up only its own hold. `wait` with `id` takes the card over (its hold becomes the only one). When `workspaceRef` is given on a new card the operation first dispatches `workspace:resolve` to validate it.
- **close**: `{ id }` releases one hold (idempotent: an id that is not open is a no-op); `{ waiter }` releases the wait a `show { wait, waiter }` is blocked on. The registry's `vscode.ask` with `sidebar` (a card of type `question`; the only registry caller that waits; `notification.show` never does) mints a `waiter` token per call and dispatches the release when the caller's `OperationContext.signal` aborts, so a disconnected `ch`/MCP caller does not leave a question up. While a wait on a card attached to a workspace is open, the presenter reports it as `vscode:modal-changed { source: "sidebar" }`, parking the workspace on idle.

`vscode:show-message` carries every editor message: `info`/`warning`/`error` (a toast, never waits), `status`, and the questions `ask` (a modal with buttons), `select` (quick pick), `input` (input box) and `pick-file` (open/save dialog), whose result is the answer (`string | string[] | null`). The API server module does the work. A question carries an optional `waiter`; `vscode:cancel-message { waiter }` ends its wait with `null` and closes a quick pick or input box (a modal or file dialog cannot be closed from code). The registry entries mint the waiter and dispatch the cancel when the caller's `signal` aborts; a cancel that arrives before its question is remembered and answers it `null` at once.

The `open-workspace` operation uses these hook modules:

Every `workspace:open` hook context carries `fresh` and `workspaceName`, decided once by the operation before the first hook point: `fresh` is true for a new worktree and false for a reopen (a wake, or a workspace discovered at project open — the payload carries `existingWorkspace`), and `workspaceName` is the name the workspace is opened under (the existing one's, else the requested one). Handlers branch on these rather than re-deriving them from the payload; `workspace:created` carries `fresh` as well.

- **create**: the project's type module (git: creates the worktree, or populates context from `existingWorkspace` data when activating discovered workspaces). Reports the workspace's description — `subtitle`, `subtitleIcon` and opaque `details` (git: the branch, the branch icon, `{ branch?, base? }`, each absent when unknown: a detached HEAD has no branch, an adopted worktree no recorded base) -- never a stand-in. Every later hook point, `workspace:created` and the returned `Workspace` carry the same fields as given
- **provision**: PluginModule -- the plugins' `after-worktree-created` hooks, for a genuinely new worktree only (`fresh`). Contributes `title`/`tags` as `metadata` (also written to the workspace's metadata file). Best-effort with internal try/catch
- **prepare**: PluginModule -- the plugins' `before-workspace-opened` hooks, on **every** open (new, app start, project open, wake). Contributes `env`, with any `_CH_*` key dropped. Best-effort with internal try/catch. The merged result becomes the setup and finalize enrichment `workspaceEnv`
- **setup**: AgentModule (starts agent server, fatal) -- passed `workspaceEnv`, which OpenCode's server manager spawns `opencode serve` with (kept in memory for restarts, forgotten on stop). Both repository hook points precede this one, so the agent never starts against a tree a setup script is still preparing, nor without its environment
- **finalize**: IdeServerModule (creates .code-workspace file -- no environment in it), ApiServerModule (stores the sidekick config: `envVars` = `workspaceEnv` overlaid with the agent's own variables for the agent terminal, `workspaceEnv` alone for every other terminal), WorktreeModule (re-reads the workspace's metadata)
- **show**: only for an open that shows a hidden workspace (see below). The workspace-registry (the workspace is listed and switchable from now on), the project's type module (acts on the showing payload's create options, e.g. a title), the AgentModule (the showing payload's prompt goes to the agent already running, once `workspace:created` announces it)

**Hidden workspaces.** `workspace:open` with `hidden: true` runs the pipeline above for a fresh workspace without the loading row, and ends in the internal `workspace:prepared` (`workspaceRef`, `projectRef`, `workspaceUrl`) instead of `workspace:created`: the presenter mounts its frame with no row, the registry holds it hidden (it resolves with `hidden: true`, so its own agent can act on it, but switch and `list-projects` leave it out), and `agent:update-status` reports nothing for it. The operation keeps the run in memory, by ref. A later `workspace:open` of the same name without `hidden` shows it instead of running the pipeline again: the loading row (it waits behind it for a hidden run still under way), the `show` hook point, the metadata read back, and `workspace:created` with `fresh: true`; the agent module then re-sends the agent's status. An open asking for another agent, or with launch options (permission mode, model, named agent), cannot take the hidden one over: it is deleted (`workspace:delete`, forced) and a new workspace is opened under the name. A hidden open of a name already hidden, or of an existing workspace, is a usage error. Nothing persists the hidden state: whoever opens hidden workspaces discards them.

The metadata a `workspace:open` reports is the `create` snapshot plus whatever provision, setup and finalize handlers **return in their results** -- so it can only be as complete as its reporters. An agent acting on its own workspace during creation writes through `workspace:set-metadata`, which is not a hook result: its `metadata:changed` event lands on a row the presenter is about to overwrite with that snapshot, and the change is lost until a restart re-reads the metadata. (OpenCode hits this readily -- it sends its initial prompt from the setup hook, one MCP call away from `workspace_set_title`.) WorktreeModule's finalize handler re-reads the metadata and contributes it; because the finalize hook point folds in last, that read supersedes the snapshot, and `workspace:created` and the returned `Workspace` both carry what the metadata store actually holds. It is best-effort -- an unreadable workspace still opens with the snapshot it had. Covered end to end by `e2e/agent-turn.e2e.ts`.

The `delete-workspace` operation uses these hook modules:

- **confirm**: DeletionDialogModule (interactive dispatches only) -- parks on the confirmation dialog and contributes the options the user picked (git: `keepBranch`), or cancels the dispatch
- **preflight**: WorktreeModule -- vetoes on workspace state (`{ blocked, reason }`). The handler owns both halves of the policy: whether the check applies (only a `removeWorktree` delete can lose work; `force` is an explicit teardown and `ignoreWarnings` the caller's opt-out) and what its findings mean -- uncommitted changes always block, unmerged commits only when git's `keepBranch` option is false, since a kept branch keeps them reachable. A handler that cannot read the state throws, failing the gate closed. The operation only sequences the gate and joins the reasons into the caller's error
- **shutdown**: ViewModule (switch active workspace + destroy view), AgentModule (kill terminals, stop server, clear MCP/TUI tracking)
- **pre-delete**: PluginModule -- the plugins' gates (`before-worktree-deleted` hooks). Runs on a quiesced workspace but _before_ `release`, so the release sweep still cleans up after anything the hook leaves holding the worktree. Skipped in force mode, which is how the progress panel's Dismiss escapes a gate that refuses (a gate that hangs never completes, so the panel never offers Dismiss — hooks have no timeout), and skipped for a runtime-only teardown (it sits after the `removeWorktree` gate). Same two-signal split as `preflight`: a returned `{ blocked, reason }` is a policy decision, a throwing handler could not tell and fails the gate closed. Unlike `preflight` it owns a progress row (`repo-hook`). HooksModule claims that row from its own `preflight` handler — the last hook point before the first progress event, and so the only place it can be claimed in time to be listed with the other steps rather than appearing halfway down a list the user is already reading — by providing the `repo-hook` capability. A project with no hook provides nothing and never sees a step that does nothing; a streaming `{ started: true }` yield then moves the row to in-progress when the script actually starts
- **release**: WindowsFileLockModule (Windows) / PosixProcessCleanupModule (POSIX) -- kill what still runs in the workspace: the process monitor's `teardownProcesses` (a fresh scan; every process attributed to the workspace, plus every process whose CWD is under it). Both run the shared flow and error policy in `release-sweep.ts` (also used by hibernate's release, which leaves out the CWD-only processes: the worktree stays); only termination is per platform. A failed scan is reported on the release result. Runs in force mode too: Dismiss follows an attempt that a refusing `pre-delete` stopped before this point, so anything the shutdown could not stop is still in the worktree, and on Windows it would lock the directory against the force removal. Skipped when `removeWorktree` is false.
- **delete**: WorktreeModule (remove git worktree), IdeServerModule (delete .code-workspace file). Skipped when `removeWorktree` is false.

Both gates run before any teardown or progress emission, so a refusal leaves the workspace untouched and the UI never sees a deletion panel. The delete operation uses an `IdempotencyInterceptor` to prevent duplicate deletions of the same workspace. Force mode (`force: true`) bypasses the interceptor and wraps hook errors in try/catch. The `workspace:deleted` domain event triggers StateModule (removes workspace from state), the presenter (drops the row from the next `UiState` snapshot), and clears the idempotency flag. When `removeWorktree` is false, only the shutdown hooks run (runtime teardown without deleting the git worktree).

The `open-project` operation runs `select-folder` (when no path/URL given), `prepare` (e.g. git init), then `resolve` (clone if URL, validate git), `register` (generate ID, store state, persist), and `discover` (find existing workspaces).

**Project types and the project store.** `ProjectStoreModule` (`src/modules/project-store-module.ts`) owns what is common to every project: the record (`<dataRoot>/projects/<dir>/config.json`, `{ type, config, color }`), project ids, badge colors and the open-project map (`resolve-project`, `list-projects`, project:open `register`, project:close `close`, app:ready `load-projects`). A project's `type` names the module that owns it; `config` is that type's opaque description, which the store persists and hands back without reading. The type's module reports both from project:open `resolve`, which the operation passes on to `register`, together with the project's `identifier` — the part of its ref after the type (see Refs in docs/ARCHITECTURE.md); the operation builds the ref from type and identifier. At startup, `load-projects` returns the saved `{ type, config }` pairs and app:ready runs `restore` once per pair: the owning module returns the project:open payload that reopens it, which app:ready dispatches like any open (so the open idempotency key, the startup screen and the open events still see the same payload as before). Two types exist: `scratch` (`ScratchProjectModule`, `src/modules/scratch/` — the one Scratch project, opened at every start with project:open `{ path, type: "scratch" }`, its workspaces plain directories, one of them kept warm with a hidden `workspace:open`), and git (`GitProjectModule`, `src/modules/git/`): its config is `{ path }`, `{ remoteUrl }` for a managed clone, or `{ path, remoteUrl }`, and it restores to `{ path }`. A record without a `type` predates types and is read as git with its top-level `path`/`remoteUrl` as config; it is rewritten in the new shape when next written.

**The workspace registry.** `WorkspaceRegistryModule` (`src/modules/workspace-registry-module.ts`) holds every open workspace of every type — name, path and its type's description (`subtitle`, `subtitleIcon`, opaque `details`), under its project's ref — and its metadata (the store, see docs/ARCHITECTURE.md "Workspace Metadata Storage"). It computes nothing about a workspace: the type's module tells it what exists through its methods (`openProject` and `track` from project:open `discover` and a reopening workspace:open `create`, `trackCreated` from a fresh `create`, `untrack` from workspace:delete `delete` once the type removed the workspace — a failed, non-forced removal keeps it registered so it can be retried). From that it answers what is the same for every type: workspace:resolve `resolve`, switch `find-candidates`, list-projects `list-workspaces`, project:close `resolve`/`close`, workspace:open `finalize` (the metadata as held now), the metadata operations (through `MetadataModule`) and the agent resolver. On a fresh workspace:open `create` it refuses a name the project already has and provides `WORKSPACE_NAME_FREE_CAPABILITY`, which a type's `create` handler requires. Git's `GitProjectModule` (`src/modules/git/module.ts`) keeps what is git's, as one module for both local and cloned projects (told apart by their config): the git-init offer, clone, restore, the project's own directories on close, discovery, adoption, worktree create/remove, status, its create/delete options and their choices (the branches; its per-project default base still rides list-workspaces as a workspace-less entry, merged by path, for the plugin module's repository automations), the clone button. Every hook point is shared by every type, so a type's handler selects itself — on the open request's payload before the project has a type, on its type after (the project or workspace ref in the hook context, `isGitProject` for git; app:ready `restore` carries the record's `type`) — and leaves other types' projects alone. A second type is one module of the same shape; `src/modules/fake-project-type.test-utils.ts` is one, in memory, for tests, and `workspace-registry-module.integration.test.ts` runs it next to the git module.

**Project type options.** What a workspace is created or deleted with beyond its name is its project type's: each type module answers app:start `register-project-types` with a declarative description (`ProjectTypeDescription`, `src/intents/project-type-options.ts` — git's is `src/modules/git/options.ts`: `base`, `tracking`, `keepBranch`). The operation merges them into one sealed `ProjectTypeOptions`, and startup fails on two types declaring one name differently, a name a core field already has, or more than one positional option. One description drives three things: the registry's `workspace.create` / `workspace.delete` input (the options merged top level, optional and without zod defaults — the default is a JSON Schema annotation, applied after routing — and the positional one appended to the CLI's positionals), the dialogs (creation-module renders the selected project's type's create options, `project:get-option-choices` supplying a dynamic select's choices, the Name suggestions and the names the type blocks; deletion-dialog-module its delete options), and the check: `workspace:open` (once the project is resolved, a URL cloned) and `workspace:delete` (before `confirm`) check `payload.options` against the owning type's description — an option it does not declare, or a value it rejects, is `ApiError("usage")` — apply its defaults, and hand every hook point the checked record. Core never reads a value; the type's handlers do. `ignoreWarnings` stays core: it is the caller's opt-out from the `preflight` veto, whatever the type objects to.

Two more traits ride the description. `namesWorkspaces`: the type names its workspaces itself — project:get-option-choices answers with the `name` the next one gets, and the creation form shows no Name field and sends that name (it asks again after each `workspace:created` in the project). `permanent`: the type's projects cannot be closed — the presenter gives them no close button and sorts their card first (`isPermanentProject`), and the type's project:close `resolve` refuses. A project:open payload may name its `type` (`{ path, type }`), for a type whose projects are not recognized from a path; every type's project:open handlers leave a payload naming another type alone.

**Add-project buttons.** The New workspace form's buttons before the project dropdown are contributions: `project:list-add-actions` collects `{ id, icon, title }` from every module in registration order (view-module's folder picker, then git's clone), and `project:add` runs the owner's flow — it answers with the project it opened (git's clone dialog), or with what to open (`{ open: {} }`, the folder picker) for the operation to dispatch `project:open` with.

After the hooks, the operation emits `project:opened` (the discovered workspaces, none open yet — the sidebar lists them as loading), then dispatches `workspace:open` per awake workspace (best-effort, continues on failure), one at a time: the active one when it is still pending (asked before each open, so switching to a loading row moves it up), else the next in sidebar order. The returned project carries the opened workspaces' URLs; the event does not. A per-key idempotency rule prevents concurrent/duplicate opens of the same project path.

The `close-project` operation uses these hook modules:

- **confirm** (interactive dispatches only): the presenter parks the dispatch on the close confirmation dialog, which may cancel or contribute `removeAll`/`removeLocalRepo`
- **resolve**: WorkspaceRegistryModule (the project's workspaces, for the teardown and the confirm dialog's count)
- **close**: WorkspaceRegistryModule (forget the project's workspaces and their metadata in memory), ProjectStoreModule (remove from state, remove the record, which frees its badge color), GitProjectModule (for a git project: unregister it from the worktree provider, remove its empty workspaces directory, and with `removeLocalRepo` delete the project's own directory — or, when it has a `remoteUrl`, its clone). They run concurrently, so each removes only its own files and then its directory if empty.

Before the close hook, the operation resolves projectId to path, gets the workspace list, then dispatches `workspace:delete { removeWorktree: false, skipSwitch: true }` per workspace for runtime-only teardown. After all workspaces are torn down, it sets active workspace to null if no other projects are open, runs the close hook, then emits `project:closed`.

`removeLocalRepo` means "delete the project's own directory" for both project kinds, and the operation enforces `removeAll ||= removeLocalRepo`: deleting the repository orphans every worktree, and `git worktree remove` can only run while the repository still exists. A **non-interactive** dispatch has no confirm hook to establish `removeAll`, so `removeLocalRepo` with any workspace present is rejected outright (a thrown `Error`, so `project:close-failed` fires and the idempotency guard resets) rather than silently orphaning them.

The `app-start` operation runs these hook points in sequence:

- **before-ready**: Env config + script declarations (no I/O, pre-Electron ready)
- **init**: Initialization (logging, shell, scripts). ElectronLifecycleModule provides `"app-ready"` capability after `app.whenReady()`; handlers needing Electron declare `requires: { "app-ready": ANY_VALUE }`.
- **show-ui**: Show starting screen, capture waitForRetry callback
- **migrations**: Bring data on disk in line with the configuration before anything reads it (state.json is loaded by now; projects are not). The workspaces-root module runs a requested move of the workspaces root (`paths.workspaces-pending`) here, on the starting screen. A handler may quit the app instead of returning (it dispatches `app:shutdown` and never resolves).
- **register-agents** / **agent-selection** / **save-agent**: Only while `agent` is set nowhere (`Config.getSource("agent")` is `default`: not in config.json, env or CLI). Collect the selectable agents, show the picker, persist the choice. Wrapped in the same retry loop `app:setup` uses.
- **check-deps**: Binary + extension checks (collect, isolated contexts). Dispatches `app:setup` if needed.
- **register-project-types**: Each project type module answers with its workspace create/delete options (`ProjectTypeOptions`, `src/intents/project-type-options.ts`); the operation merges and seals them, failing startup on a clash. Before `start`, which serves the operation registry whose `workspace.create` / `workspace.delete` input they extend.
- **start**: Start servers with capability-based ordering (`apiPort` → `ideServerPort` → downstream handlers).

Agent selection **must** precede `check-deps`: the deps check is agent-specific — each agent module reports its missing binary only when it is the configured agent — so checking before the agent is known yields an empty binary list and the chosen agent's binary is never downloaded. `check-deps` therefore receives a non-null `configuredAgent`.

The multi-phase design ensures config is loaded before Electron ready, servers are running before data is loaded (start hook modules read ports from capabilities). Errors in early hooks abort startup.

The `app-shutdown` operation runs four hook points in sequence:

- **drain**: Lets confirmed work in flight finish before anything is disposed; each handler bounds its own wait. `workspace-lifecycle` waits (30 s at most) until no workspace holds a `delete` claim, which it releases on `workspace:deleted` / `workspace:delete-failed`. Without it, closing the window mid-deletion destroyed the window under the deletion's last auto-switch and the process exit left the worktree, branch and workspace file behind, with nothing to resume the deletion. It also waits (5 s at most) for opens in flight, from the `create` hook point to `workspace:created` / `workspace:create-failed`, and its interceptor cancels the opens `project:open` still has queued: an agent server started while `stop` disposes the agents failed the open or outlived the app. Hidden opens are scratch's own, which drains them itself. It precedes `stop` because `stop` handlers run concurrently.
- **stop**: All lifecycle modules dispose their resources independently (best-effort). The dispatcher's `collect()` isolates each handler: a throwing one is logged (`hook error` warning) and the rest still run, so a handler wraps nothing in try/catch except steps that must not stop the rest of its own disposal. A shutdown idempotency interceptor (boolean flag) ensures only one execution proceeds across the `window-all-closed` and `before-quit` entry points, both registered by `electron-lifecycle-module`. Electron does not wait for async `before-quit` listeners, so that module holds every quit (`preventDefault`) until app:shutdown reaches its `quit` hook, which releases it.
- **handoff**: Starts what outlives the process, once everything is released: the auto-updater's `quitAndInstall()` when `installUpdate` is set. It must not run in `stop` -- it spawns the installer (Windows) or swaps and relaunches the AppImage (Linux) on the spot, which would race the teardown -- nor after electron's own `app.quit()`, whose on-quit install skips the relaunch. Its own `app.quit()` is held by the `before-quit` gate like any other.
- **quit**: `electron-lifecycle-module` releases the gate and calls `app.quit()`.

---

## Domain Events

Operations emit domain events via `ctx.emit()`. The dispatcher delivers these to all module event subscribers. The presenter folds relevant events into the `UiState` snapshot it pushes on `api:ui:state`:

```
Operation
    |
    +-- ctx.emit({ type: "workspace:switched", payload })
    |
    v
Dispatcher delivers to subscribers
    |
    +-- PresentationModule -> rebuild UiState -> push api:ui:state -> Renderer
    +-- BadgeModule        -> updates dock badge
    +-- WindowTitleModule  -> updates window title
```

### Workspace Switching Example

The `workspace:switched` event is emitted through the intent dispatcher via `SwitchWorkspaceOperation`:

- `SwitchWorkspaceOperation` runs the `activate` hook (resolves workspace; view-module records the new active surface) then emits `workspace:switched` via `ctx.emit()` — the renderer swaps the visible workspace iframe when the event lands
- Other operations dispatch `workspace:switch` intents for active-workspace changes (e.g., `HibernateWorkspaceOperation` moves away from the workspace it hibernates). `workspace:open` does not: the presenter lands on `workspace:created`, as only it knows whether the user is still waiting
- Null deactivation (delete last workspace, close last project) emits `workspace:switched(null)` directly via `ctx.emit()` without going through the intent
- The presenter subscribes to `workspace:switched`, updates the active workspace in its view-model, and pushes the new `UiState` snapshot (the renderer swaps the visible iframe)
- `WindowTitleModule` subscribes to `workspace:switched` and updates the window title

### Domain Events Table

**Workspace identity.** Every workspace event payload carries the same identity, spread in from `workspaceIdentityPayloadSchema` (`src/intents/contract.ts`): `workspaceRef`, `projectRef`, `workspaceName`, `projectId` — written once, so the events cannot drift apart, and every consumer (and `eventWorkspaceRef` in `src/api/events.ts`) finds the workspace at the top-level `workspaceRef`. Operations build it with `workspaceIdentityPayload(identity)` from what `resolveWorkspaceIdentity` returned. The exceptions say so in their schema:

- The failure events (`workspace:hibernate-failed`, `workspace:wake-failed`, `workspace:delete-failed`) carry `workspaceRefIdentitySchema` — `workspaceRef`, `projectRef`, `workspaceName`, all read from the ref by `workspaceRefIdentity(ref)` — and no `projectId`: they are also emitted for a ref that never resolved (the idempotency guard resets on them), when there is no project to name.
- `workspace:loading` and `workspace:create-failed` concern a workspace that does not exist yet and carry `{ projectRef, workspaceName }`, no ref: a creation refused because the name is taken would otherwise name the workspace that already has it.

| Event                         | Payload (beyond the identity)                                                                         | Description                                                                                                        |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `workspace:loading`           | `{ projectRef, workspaceName, stealFocus? }` (no identity)                                            | A fresh creation started                                                                                           |
| `workspace:created`           | `{ fresh, subtitle?, subtitleIcon?, details?, metadata, workspaceUrl, agent?, stealFocus?, source? }` | A workspace finished opening (fresh creation or reopen)                                                            |
| `workspace:create-failed`     | `{ projectRef, workspaceName, error, source? }` (no identity)                                         | An open failed                                                                                                     |
| `workspace:prepared`          | `{ workspaceRef, projectRef, workspaceUrl }`                                                          | A hidden open (`hidden: true`) finished: mount its frame, no row. Internal (not forwarded to clients)              |
| `workspace:switched`          | `{ projectName, metadata }`, or `null` for a deselect                                                 | Active workspace changed                                                                                           |
| `workspace:metadata-changed`  | `{ key, value: string \| null }`                                                                      | Metadata key set or deleted                                                                                        |
| `workspace:hibernated`        | —                                                                                                     | Hibernation teardown finished                                                                                      |
| `workspace:woken`             | —                                                                                                     | A hibernated workspace is back online                                                                              |
| `workspace:deleted`           | `{ worktreeRemoved }`                                                                                 | Deleted (or torn down at project close)                                                                            |
| `workspace:deletion-progress` | `{ options, operations, completed, hasErrors, blockingProcesses? }`                                   | Full deletion state on every step                                                                                  |
| `workspace:*-failed`          | `{ error }` (hibernate, wake); nothing more (delete) — ref identity only                              | The dispatch ended without its effect                                                                              |
| `agent:status-updated`        | `{ active, status }`                                                                                  | A workspace's aggregated agent status changed                                                                      |
| `agent:restarted`             | `{ port }`                                                                                            | The workspace's agent server restarted                                                                             |
| `project:opened`              | `{ project: Project, path?, git? }`                                                                   | Project was opened                                                                                                 |
| `project:closed`              | `{ projectId, projectRef }`                                                                           | Project was closed                                                                                                 |
| `option-choices:updated`      | `{ projectId, projectRef, fields, nameSuggestions, blockedNames }`                                    | A project's dynamic option choices, after a refresh                                                                |
| `shortcut:key-pressed`        | `ShortcutKey`                                                                                         | Shortcut action key pressed (presenter interprets it; mode is recomputed and shipped in the snapshot, not emitted) |
| `setup:progress`              | `{ step, message }`                                                                                   | Setup progress update                                                                                              |

---

## Composition Root

The main process uses a composition-root pattern in `src/main.ts`. All services are constructed (pure, no I/O), all operations and modules are registered, then `app:start` is dispatched to orchestrate the startup flow:

```
index.ts (composition root)
    |
    +-- Construct all services (no I/O)
    +-- Create Dispatcher + HookRegistry
    +-- Register all operations (25+)
    +-- Create PresentationModule (the presenter: owns api:ui:state + api:ui:event)
    +-- Register all modules (30+)
    +-- Dispatch app:start intent
              |
              v
        AppStartOperation
              |
              +-- "before-ready" (env config, script declarations)
              +-- "init" (app.whenReady() provides "app-ready" capability,
              |           logging, shell, scripts)
              +-- "show-ui" (starting screen)
              +-- "migrations" (settle on-disk data, e.g. a moved workspaces root)
              +-- "register-agents"/"agent-selection"/"save-agent" (first run only)
              +-- "check-deps" (binary/extension checks -> app:setup if needed)
              +-- "register-project-types" (each type's create/delete options, sealed)
              |
              +-- "start" hook point (servers, wiring)
              |     ApiServerModule -> IdeServerModule -> AgentModules,
              |     TelemetryModule, AutoUpdaterModule, McpModule, etc.
              |
              +-- Renderer notified -> ready
```

---

## External System Access Rules

**CRITICAL**: All external system access MUST go through abstraction interfaces. Direct library/module usage is forbidden in service code.

| External System    | Interface              | Implementation                | Forbidden Direct Access     |
| ------------------ | ---------------------- | ----------------------------- | --------------------------- |
| Filesystem         | `FileSystemBoundary`   | `DefaultFileSystemBoundary`   | `node:fs/promises` directly |
| HTTP requests      | `HttpClient`           | `DefaultNetworkLayer`         | `fetch()` directly          |
| Port operations    | `PortManager`          | `DefaultNetworkLayer`         | `net` module directly       |
| Process spawning   | `ProcessRunner`        | `ExecaProcessRunner`          | `execa` directly            |
| Build info         | `BuildInfo`            | `ElectronBuildInfo`           | `app.isPackaged` directly   |
| Platform info      | `PlatformInfo`         | `NodePlatformInfo`            | `process.platform` directly |
| Path resolution    | `PathProvider`         | `DefaultPathProvider`         | Hardcoded paths             |
| Path normalization | `Path` (class)         | Self-normalizing object       | Manual string manipulation  |
| Blocking processes | `WorkspaceLockHandler` | `WindowsWorkspaceLockHandler` | Direct PowerShell calls     |

**Why this matters:**

1. **Testability**: Unit tests inject mocks; no real I/O in unit tests
2. **Boundary testing**: Real implementations tested in `*.boundary.test.ts`
3. **Consistency**: Unified error handling (e.g., `FileSystemError`, `ServiceError`)
4. **Maintainability**: Single point of change for external dependencies

**Exception - Pure Libraries:**

A pure library with no I/O or side effects is acceptable for direct usage — we abstract our own I/O, not the internals of external libraries.

**Implementation pattern:**

```typescript
// CORRECT: Inject interface via constructor
class MyService {
  constructor(
    private readonly fs: FileSystemBoundary,
    private readonly http: HttpClient
  ) {}

  async doWork() {
    const data = await this.fs.readFile("/path");
    const response = await this.http.fetch("http://api/endpoint");
  }
}

// WRONG: Direct imports
import * as fs from "node:fs/promises";
class MyService {
  async doWork() {
    const data = await fs.readFile("/path", "utf-8"); // Not testable
  }
}
```

---

## Platform Abstractions

### FileSystemBoundary

`FileSystemBoundary` provides a testable abstraction over `node:fs/promises`. Services that need filesystem access receive `FileSystemBoundary` via constructor injection.

```typescript
interface FileSystemBoundary {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  mkdir(path: string, options?: MkdirOptions): Promise<void>;
  readdir(path: string): Promise<readonly DirEntry[]>;
  unlink(path: string): Promise<void>;
  rm(path: string, options?: RmOptions): Promise<void>;
  copyTree(src: string, dest: string): Promise<CopyTreeResult>;
}

interface CopyTreeResult {
  copiedCount: number; // Number of files copied
  skippedSymlinks: readonly string[]; // Paths of symlinks skipped (security)
}
```

**copyTree Behavior:**

- Copies files and directories recursively from `src` to `dest`
- Uses `fs.copyFile()` internally for correct binary file handling
- Skips symlinks (security measure - prevents symlink attacks)
- Overwrites existing destination files
- Creates parent directories as needed
- Throws `FileSystemError` with `ENOENT` if source doesn't exist

**Error Handling:**

All methods throw `FileSystemError` (extends `ServiceError`) with mapped error codes:

| Code        | Description                         |
| ----------- | ----------------------------------- |
| `ENOENT`    | File/directory not found            |
| `EACCES`    | Permission denied                   |
| `EEXIST`    | File/directory already exists       |
| `ENOTDIR`   | Not a directory                     |
| `EISDIR`    | Is a directory (when file expected) |
| `ENOTEMPTY` | Directory not empty                 |
| `UNKNOWN`   | Other errors (check `originalCode`) |

**Testing with Behavioral Mocks:**

```typescript
import { createFileSystemMock, file, directory, symlink } from "../platform/filesystem.state-mock";

// Create mock with initial filesystem state
const mock = createFileSystemMock({
  entries: {
    "/projects": directory(),
    "/projects/config.json": file('{"key": "value"}'),
    "/projects/bin/run.sh": file("#!/bin/bash", { executable: true }),
    "/projects/current": symlink("/projects/v1"),
  },
});

// Simulate error on specific entry
const mockWithError = createFileSystemMock({
  entries: {
    "/protected.txt": file("secret", { error: "EACCES" }),
  },
});

// Inject into service
const service = new ProjectStore(projectsDir, mock);

// Assert filesystem state after operations
await service.saveConfig({ debug: true });
expect(mock).toHaveFile("/projects/config.json");
expect(mock).toHaveFileContaining("/projects/config.json", "debug");

// Access state directly via $ property
expect(mock.$.entries.size).toBe(4);

// Use snapshot for unchanged assertions
const snapshot = mock.$.snapshot();
await expect(mock.readFile("/missing")).rejects.toThrow();
expect(mock).toBeUnchanged(snapshot);
```

**Boundary test file:** `filesystem.boundary.test.ts`

### NetworkLayer

NetworkLayer provides unified interfaces for all localhost network operations, designed following the Interface Segregation Principle. Consumers depend only on the specific interface(s) they need.

```
+-----------------------------------------------------------------------+
|                         Focused Interfaces                               |
|  +-------------------+ +-------------------+ +-----------------------+  |
|  |    HttpClient     | |     SseClient     | |     PortManager       |  |
|  |  fetch(url, opts) | | createSseConn()   | |  findFreePort()       |  |
|  |                   | |                   | |  getListeningPorts()  |  |
|  +-------------------+ +-------------------+ +-----------------------+  |
+-----------------------------------------------------------------------+
                                |
                                v
+-----------------------------------------------------------------------+
|                       DefaultNetworkLayer                                |
|                  implements HttpClient, PortManager                      |
|                                                                          |
|  Single class that implements both interfaces for convenience.           |
|  Consumers inject only the interface(s) they need.                       |
+-----------------------------------------------------------------------+
```

**Interface Responsibilities:**

| Interface     | Methods                    | Purpose                                | Used By                                             |
| ------------- | -------------------------- | -------------------------------------- | --------------------------------------------------- |
| `HttpClient`  | `fetch(url, options)`      | HTTP GET with timeout support          | IdeServerModule, OpenCodeServerManager              |
| `PortManager` | `listenOnFreePort(server)` | Bind a server to a free port (no race) | ClaudeCodeServerManager, McpServer, ApiServerModule |
| `PortManager` | `findFreePort()`           | Find a free port without holding it    | IdeServerModule, OpenCodeServerManager              |

`findFreePort()` releases the port before returning it, so the caller can lose it before binding
(to another process, or briefly to the kernel still tearing down the probe socket) and must handle
`EADDRINUSE`. Use it only when the port must be known before the socket exists — e.g. to pass to a
child process that binds it itself. When the caller owns the server, `listenOnFreePort()` binds and
reports in one step and cannot lose the port.

**Dependency Injection:**

```typescript
// DefaultNetworkLayer implements both interfaces
const networkLayer = new DefaultNetworkLayer();

// Inject only the interface(s) each consumer needs
const serverManager = new OpenCodeServerManager(
  runner,
  networkLayer,
  fsLayer,
  networkLayer,
  pathProvider,
  logger
);
const ideServerModule = new IdeServerModule(config, runner, networkLayer, networkLayer);
```

**Testing with Mock Utilities:**

```typescript
import { createMockHttpClient } from "../platform/network.test-utils";
import { createPortManagerMock } from "../platform/port-manager.state-mock";

const mockHttpClient = createMockHttpClient({
  response: new Response(JSON.stringify({ status: "ok" }), { status: 200 }),
});

const portManager = createPortManagerMock([9999]);

const service = new SomeService(mockHttpClient, portManager);
```

**waitForPort() Utility:**

For boundary tests that need to wait for a server to start:

```typescript
import { waitForPort, CI_TIMEOUT_MS } from "../platform/network.test-utils";

// Start a server process
const proc = await startServer();

// Wait for it to be ready (uses longer timeout in CI)
const timeout = process.env.CI ? CI_TIMEOUT_MS : 5000;
await waitForPort(8080, timeout);

// Now safe to connect
```

**Boundary test file:** `network.boundary.test.ts`

### ProcessRunner

`ProcessRunner` provides a unified interface for spawning processes:

```typescript
// ProcessRunner returns a SpawnedProcess handle synchronously
const proc = runner.run("codium-server", ["--port", "8080"], { cwd: "/app", env: cleanEnv });
console.log(`PID: ${proc.pid}`);

// Wait for completion (never throws for exit status)
const result = await proc.wait();
if (result.exitCode !== 0) {
  console.error(result.stderr);
}
```

**SpawnedProcess Handle:**

| Property/Method  | Description                                                      |
| ---------------- | ---------------------------------------------------------------- |
| `pid`            | Process ID (undefined if spawn failed)                           |
| `kill(signal?)`  | Send signal (default: SIGTERM). Returns true if sent.            |
| `wait(timeout?)` | Wait for exit. Returns `ProcessResult` with exitCode/signal/etc. |

**Graceful Shutdown with Timeout Escalation:**

```typescript
// Send SIGTERM and wait up to 5s
proc.kill("SIGTERM");
const result = await proc.wait(5000);

// If still running after timeout, escalate to SIGKILL
if (result.running) {
  proc.kill("SIGKILL");
  await proc.wait();
}
```

**ProcessResult Fields:**

| Field        | Type             | Description                                                                                         |
| ------------ | ---------------- | --------------------------------------------------------------------------------------------------- |
| `exitCode`   | `number \| null` | Exit code (null if killed/timeout/spawn error)                                                      |
| `signal`     | `string?`        | Signal name if killed (e.g., "SIGTERM")                                                             |
| `running`    | `boolean?`       | True if still running after wait(timeout)                                                           |
| `stdout`     | `string`         | Captured stdout                                                                                     |
| `stderr`     | `string`         | Captured stderr (includes spawn errors like ENOENT)                                                 |
| `spawnError` | `string?`        | Node's errno when the process never started (`ENOENT`, `EACCES`). Branch on this, never on `stderr` |

**Platform-specific kill behavior:**

- **Windows**: `TerminateProcess` on every descendant (from a process snapshot), then the process (immediate forceful termination) because WM_CLOSE cannot signal console processes and CTRL_C_EVENT cannot be sent to detached processes. When no snapshot can be taken, `taskkill /t /f` kills the tree instead
- **No snapshot elsewhere**: the scan is tried once more, then only the process itself is signalled, with a warning
- **Unix**: Uses two-phase SIGTERM -> SIGKILL with configurable timeouts

**Kill Timeouts:**

```typescript
// Default timeouts (1 second each)
import { PROCESS_KILL_GRACEFUL_TIMEOUT_MS, PROCESS_KILL_FORCE_TIMEOUT_MS } from "./process";

// Use with the new kill() API
const result = await proc.kill(
  PROCESS_KILL_GRACEFUL_TIMEOUT_MS, // 1000ms for SIGTERM
  PROCESS_KILL_FORCE_TIMEOUT_MS // 1000ms for SIGKILL
);

if (!result.success) {
  console.error("Process did not terminate");
}
```

**Testing with Mocks:**

```typescript
import { createMockProcessRunner } from "../platform/process.state-mock";

// Create mock with controllable behavior and state tracking
const runner = createMockProcessRunner();

// Inject into service
const service = new SomeService(runner);
```

**Boundary test file:** `process.boundary.test.ts`

### Path Class

The `Path` class normalizes filesystem paths to a canonical internal format:

- **POSIX separators**: Always forward slashes (`/`)
- **Absolute only**: Throws on relative paths
- **Case normalization**: Lowercase on Windows
- **Clean format**: No trailing slashes, resolved `..` segments

```typescript
import { Path } from "../utils/path/path";

const p = new Path("C:\\Users\\Name");
p.toString(); // "c:/users/name" (Windows)
p.toNative(); // "c:\users\name" (for OS APIs)
p.equals("C:/users/name"); // true (case-insensitive on Windows)
```

**When to Use Each Method:**

| Method        | Use Case                                            |
| ------------- | --------------------------------------------------- |
| `toString()`  | Map keys, comparisons, JSON serialization           |
| `toNative()`  | (Internal use by FileSystemBoundary, ProcessRunner) |
| `equals()`    | Path comparison (handles different formats)         |
| `isChildOf()` | Containment checks (not `startsWith()`)             |

**IPC Boundary Handling:**

```
Renderer (strings) --IPC--> Main Process IPC Handlers --> Services (Path objects)
                              |
                              +- INCOMING: new Path(payload.path)
                              +- OUTGOING: path.toString() (automatic via toJSON)
```

- **Shared types in `src/shared/`**: Use `string` for paths (IPC compatibility)
- **Internal services**: Use `Path` objects for all path handling
- **Renderer**: Receives pre-normalized strings; safe to compare with `===`

**Common Patterns:**

```typescript
// Creating Path from external input
const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
const projectPath = new Path(result.filePaths[0]);

// Using paths in Maps
const views = new Map<string, WebContentsView>();
views.set(path.toString(), view);
views.get(path.toString());

// Path comparison
if (workspacePath.equals(projectRoot)) { ... }

// Containment checks
if (workspacePath.isChildOf(projectRoot)) { ... }
```

**Testing with Paths:**

```typescript
// Verify a path was stored correctly
const stored = service.getPath();
expect(stored.toString()).toBe("/normalized/path");

// Compare path equality
expect(path1.equals(path2)).toBe(true);

// Mock PathProvider returns Path objects
const mockPathProvider = createMockPathProvider({
  vscodeDir: new Path("/test/vscode"),
  projectsDir: new Path("/test/projects"),
});
```

### BuildInfo and PathProvider

The application uses dependency injection to abstract build mode detection and path resolution.

**Interfaces (defined in `src/boundaries/platform/`):**

| Interface            | Purpose                                    |
| -------------------- | ------------------------------------------ |
| `BuildInfo`          | Build mode detection (`isDevelopment`)     |
| `PlatformInfo`       | Platform detection (`platform`, `homeDir`) |
| `PathProvider`       | Application path resolution                |
| `FileSystemBoundary` | Filesystem operations (read, write, mkdir) |

**Implementations:**

| Class                       | Location          | Description                                  |
| --------------------------- | ----------------- | -------------------------------------------- |
| `ElectronBuildInfo`         | `src/main/`       | Uses `app.isPackaged`                        |
| `NodePlatformInfo`          | `src/main/`       | Uses `process.platform`, `os.homedir()`      |
| `DefaultPathProvider`       | `src/boundaries/` | Computes paths from BuildInfo + PlatformInfo |
| `DefaultFileSystemBoundary` | `src/boundaries/` | Wraps `node:fs/promises` with error mapping  |

**Instantiation Order (in `src/main.ts`):**

1. Module level (before `app.whenReady()`):
   - Create `ElectronBuildInfo`, `NodePlatformInfo`, `DefaultPathProvider`, `DefaultFileSystemBoundary`
   - Call `redirectElectronDataPaths(pathProvider)` - requires paths early
2. In `bootstrap()`:
   - Pass `pathProvider` and `fileSystemLayer` to services via constructor DI
3. In `startServices()` (construction phase):
   - Construct all remaining services (IdeServerModule, agent services, etc.)
   - No I/O -- constructors/factories only
4. In `startServices()` (dispatch phase):
   - Wire intent dispatcher, get API, then dispatch `app:start`
   - Lifecycle modules handle all I/O (starting servers, loading data, wiring callbacks)

**Testing with PathProvider:**

```typescript
const mockPathProvider = createMockPathProvider({
  vscodeDir: "/test/vscode",
});
const service = new VscodeSetupService(mockRunner, mockPathProvider, mockFs);
```

---

## Shell and Platform Layers

Electron APIs are abstracted behind testable interfaces in two domains:

| Domain   | Location             | Purpose                       | Examples                                            |
| -------- | -------------------- | ----------------------------- | --------------------------------------------------- |
| Platform | `services/platform/` | OS/runtime abstractions       | `AppBoundary`, `DialogBoundary`, `ImageBoundary`    |
| Shell    | `services/shell/`    | Visual container abstractions | `WindowBoundary`, `ViewBoundary`, `SessionBoundary` |

**Dependency Rule**: Shell layers may depend on Platform layers, but not vice versa.

**Architecture:**

```
+-----------------------------------------------------------------------------+
|                             Main Process Components                         |
|  +-----------------+  +-----------------+  +-----------------------------+  |
|  | WindowManager   |  |  ViewManager    |  |    BadgeManager             |  |
|  | ShortcutCtrl    |  |                 |  |                             |  |
|  +--------+--------+  +--------+--------+  +-------------+---------------+  |
|           |                    |                         |                  |
+-----------|--------------------|--------------------------|-----------------+
            |                    |                         |
+-----------v--------------------v--------------------------v-----------------+
|                          Abstraction Layers                                 |
|  +---------------------------------+  +-----------------------------------+ |
|  |          Shell Layers           |  |         Platform Layers           | |
|  |         (services/shell/)       |  |       (services/platform/)        | |
|  |  WindowBoundary ---> ImageBoundary ---+--+-> ImageBoundary                      | |
|  |       v                         |  |   DialogBoundary                     | |
|  |  ViewBoundary ---> SessionBoundary    |  |   AppBoundary                        | |
|  |                                 |  |   MenuBoundary                       | |
|  +---------------------------------+  +-----------------------------------+ |
+-----------------------------------------------------------------------------+
            |                    |                         |
+-----------v--------------------v--------------------------v-----------------+
|                            Electron APIs                                    |
|  BaseWindow    WebContentsView    session    ipcMain    dialog    app       |
|  nativeImage   Menu                                                         |
+-----------------------------------------------------------------------------+
```

**Layer Dependency Rules:**

| Rule                 | Description                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| Shell -> Platform    | Shell layers may depend on Platform layers (e.g., WindowBoundary uses ImageBoundary for overlay icons) |
| Platform -> Platform | Platform layers are independent (no dependencies on each other)                                        |
| Shell -> Shell       | Shell layers may depend on each other (e.g., ViewBoundary uses SessionBoundary)                        |
| Platform -/> Shell   | Platform layers may NOT depend on Shell layers                                                         |

**Handle-Based Design:**

Layers return opaque handles instead of raw Electron objects:

| Layer             | Returns         | Instead of        |
| ----------------- | --------------- | ----------------- |
| `WindowBoundary`  | `WindowHandle`  | `BaseWindow`      |
| `ViewBoundary`    | `ViewHandle`    | `WebContentsView` |
| `SessionBoundary` | `SessionHandle` | `Session`         |
| `ImageBoundary`   | `ImageHandle`   | `NativeImage`     |

This pattern:

- Prevents Electron types from leaking into manager code
- Enables behavioral mocks that just return `{ id: "test-1", __brand: "ViewHandle" }`
- Centralizes all Electron access in layer implementations

**Example:**

```typescript
// Interface returns handles, not Electron objects
interface ViewBoundary {
  createView(options: ViewOptions): ViewHandle; // Returns handle
  loadURL(handle: ViewHandle, url: string): Promise<void>;
  destroy(handle: ViewHandle): void;
}

// Branded type prevents accidental mixing
interface ViewHandle {
  readonly id: string;
  readonly __brand: "ViewHandle";
}
```

**Behavioral Mocks for Layers:**

```typescript
import { createViewBoundaryMock } from "../shell/view.state-mock";

// Create mock with state access via $ property
const mock = createViewBoundaryMock();

// All ViewBoundary methods work with in-memory state
const handle = mock.createView({ backgroundColor: "#1e1e1e" });
await mock.loadURL(handle, "http://127.0.0.1:8080");

// State access via $ property
const snapshot = mock.$.snapshot();

// Custom matchers for assertions
expect(mock).toHaveView(handle.id);
expect(mock).toHaveView(handle.id, {
  url: "http://127.0.0.1:8080",
  attachedTo: null,
  backgroundColor: "#1e1e1e",
});
```

**Error Handling:**

Each domain has its own error class with typed codes:

```typescript
// Platform errors
throw new PlatformError("IMAGE_NOT_FOUND", `No image at path: ${path}`);

// Shell errors include handle context
throw new ShellError("VIEW_NOT_FOUND", `View ${handle.id} not found`, handle.id);
```

**Error codes:**

| Domain   | Error Codes                                                                       |
| -------- | --------------------------------------------------------------------------------- |
| Platform | `DIALOG_CANCELLED`, `IMAGE_NOT_FOUND`, `IMAGE_LOAD_FAILED`, `APP_NOT_READY`       |
| Shell    | `WINDOW_NOT_FOUND`, `VIEW_NOT_FOUND`, `VIEW_DESTROYED`, `SESSION_NOT_FOUND`, etc. |

**Boundary Tests:**

Shell layers are tested against real Electron APIs in `src/boundaries/shell/`: boundary tests
for `DialogBoundary` (`dialog.boundary.test.ts`) and `OsNotificationBoundary`
(`os-notification.boundary.test.ts`), integration tests for the rest (`window`, `view`,
`session`, `image`, `dialog`, `window-manager`, `ui-view-manager` `*.integration.test.ts`).
IPC has no layer of its own: it is `ViewBoundary.send` / `onIpc`, scoped to a view's webContents.

---

## Service Patterns

### Dependency Injection

Services use constructor DI for testability (NOT singletons):

```typescript
// Service with injected dependencies
class DiscoveryService {
  constructor(
    private readonly portManager: PortManager,
    private readonly instanceProbe: InstanceProbe
  ) {}
}

// Services owned and wired in main process
// Example from bootstrap() and startServices():
const networkLayer = new DefaultNetworkLayer();
const processRunner = new ExecaProcessRunner();
const binaryDownloadService = new DefaultBinaryDownloadService(...);
vscodeSetupService = new VscodeSetupService(processRunner, pathProvider, fsLayer, platformInfo, binaryDownloadService);
ideServerModule = new IdeServerModule(config, processRunner, networkLayer, networkLayer);
```

### WorkspaceLockHandler

`WorkspaceLockHandler` detects and manages processes that block file operations (Windows-only). It uses a three-operation model:

| Method                | Description                                                       |
| --------------------- | ----------------------------------------------------------------- |
| `detect(path)`        | Detect processes with handles on files under path (full scan)     |
| `detectCwd(path)`     | Detect processes with CWD under path (lightweight, no RM/handles) |
| `killProcesses(pids)` | Kill processes by PID array via taskkill                          |
| `closeHandles(path)`  | Close file handles in path (requires UAC elevation on Win 10)     |

```typescript
// Factory creates platform-specific implementation
const workspaceLockHandler = createWorkspaceLockHandler(
  processRunner,
  platformInfo,
  pathProvider,
  logger
);

// Windows: Restart Manager and the handle table via the native addon (ProcessRunner.findDirectoryHolders)
// Other platforms: Returns undefined (detection steps skipped)
```

**Three-Operation Workflow:**

```
detect(path)           ->  Returns BlockingProcess[] (full: RM + CWD + handles)
detectCwd(path)        ->  Returns BlockingProcess[] (lightweight: CWD only)
    |
    +- killProcesses(pids) ->  Terminates processes by PID array
    |
    +- closeHandles(path)  ->  Closes file handles (may require elevation)
```

**Usage in Deletion Flow:**

```typescript
// In CoreModule.executeDeletion()
if (unblock === "kill") {
  await workspaceLockHandler.killProcesses();
} else if (unblock === "close") {
  await workspaceLockHandler.closeHandles();
}

// Proactive detection runs after cleanup, before workspace removal
const detected = await workspaceLockHandler.detect(workspacePath);
if (detected.length > 0) {
  emitProgress({ step: "detecting-blockers", blockingProcesses: detected, hasErrors: true });
}
```

**BlockingProcess Type:**

```typescript
interface BlockingProcess {
  readonly pid: number;
  readonly name: string;
  readonly commandLine: string;
  readonly files: readonly string[]; // Locked files (relative to detected path)
  readonly cwd: string | null; // Process working directory
}
```

**Testing with Mocks:**

```typescript
import { createMockWorkspaceLockHandler } from "../platform/workspace-lock-handler.test-utils";

// Return specific blocking processes
const mockHandler = createMockWorkspaceLockHandler({
  initialProcesses: [
    {
      pid: 1234,
      name: "node.exe",
      commandLine: "node server.js",
      files: ["index.js"],
      cwd: "/app",
    },
  ],
});

// Inject into CoreModule
const module = new CoreModule(api, { ...deps, workspaceLockHandler: mockHandler });
```

**Boundary test file:** `workspace-lock-handler.boundary.test.ts`

### Native Addon (`codehydra-native.<platform>-<arch>.node`)

Every OS query `ProcessRunner` makes, in process instead of by spawning a tool:
a Rust crate built as a Node addon with napi-rs. It replaced `ps`, `lsof`, `pgrep`,
`taskkill`, `getconf`, `netstat`, PowerShell/WMI, `/proc` parsing and the former C# helper
`codehydra-procs.exe`.

| Export                       | Library                                                                                         | Used by                                                                                             |
| ---------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `listProcessesAsync`         | [sysinfo](https://crates.io/crates/sysinfo), Linux `procfs.rs` (command line, cwd, environment) | `listProcesses`, `findListeningProcesses` (names), `findDirectoryHolders`, tree kills (descendants) |
| `listeningSocketsAsync`      | [listeners](https://crates.io/crates/listeners), Linux `procfs.rs` (with `pids`)                | `findListeningPorts` (with `pids`), `findListeningProcesses`                                        |
| `restartManagerHoldersAsync` | [restart-manager](https://crates.io/crates/restart-manager)                                     | `findDirectoryHolders` with `files` (Windows): who holds a file in the folder                       |
| `openFilesUnderAsync`        | our own `open_files.rs` (the system handle table)                                               | `findDirectoryHolders` with `files` (Windows): which files                                          |

```
native/src/lib.rs                  -> Exports; #![deny(unsafe_code)]
native/src/open_files.rs           -> Windows only, the one module with `unsafe` (allowed there)
native/src/procfs.rs               -> Linux: the /proc reads the polled scans make themselves
native/src/once.rs                 -> What the process scan remembers per process (pid, start time, name)
native/rust-toolchain.toml         -> Pinned Rust version (rustup installs it on first use)
dist/bin/codehydra-native.*.node   -> pnpm build:wrappers (scripts/build-native.ts; fails without `cargo`)
out/main/assets/bin/               -> Bundled with the other binaries; packaged as bin/
```

Every export is async and runs on the libuv thread pool. What the libraries
report is passed on as it is: Windows names keep `.exe` and working
directories their trailing `\`, and processes the OS will not describe to us
(other users' on macOS, protected ones on Windows) come back with little more
than a name, and their sockets are not listed.

`procfs.rs` exists because the process monitor polls every few seconds and the
libraries read everything for every process. With `pids`, the socket scan reads
`/proc/net/tcp{,6}` once and then only those processes' fds, where the
listeners crate resolves every fd on the machine. The process scan reads the
working directory and environment only from processes this one may read (not
kernel threads, not other users' unless root), no command line from kernel
threads, and the command line and environment once per process, where sysinfo
re-reads every empty or unreadable one on every scan. A working directory is
read on every scan (a process can `cd`) unless the process refused it once:
same uid but not dumpable, or in a user namespace out of reach. On macOS and
Windows sysinfo still reads all three, but the command line and environment
only once per process, in a second refresh of just the new processes.
"Once per process" is per pid, start time and name (`once.rs`): a reused pid or
an exec reads again.

`procfs.rs` is plain `std::fs`, so it compiles on every platform and lib.rs
picks a platform with `cfg!()`: every branch builds and lints on any OS. CI
also lints for the Windows and macOS targets and runs `cargo test`.

`open_files.rs` exists because no crate lists the files a process holds open.
It reads `NtQuerySystemInformation(SystemExtendedHandleInformation)`, keeps the
"File" handles of the asked-about pids, duplicates each into this process and
asks for its path (`GetFileType` first, so pipes are skipped). Asking for a
handle's name can block forever, so names resolve on one worker thread: a
query stuck past 500 ms is abandoned with its thread (and its handle leaked,
never closed), within 5 s in total.

A packaged build carries the addon of every platform, because CI builds once on
Linux and packages that output for each OS. The addons come from the
`Build & test` matrix (the `test` job of `build.yaml`, which `ci.yaml` and `release.yaml` both call):
each OS leg builds its platform's addon, runs the whole suite against it and
uploads it, and `build.yaml` bundles exactly those files — what ships is what
was tested. The macOS leg also cross-builds the x86_64 addon on its arm64
runner; that one is built, not tested. `main.ts` loads the file matching the running
platform (`native-addon.ts`); a missing one fails startup rather than leaving
the process monitor silently empty. Boundary tests load it with
`nativeAddon()` (`process.boundary-test-utils.ts`), which throws when it has
not been built.

---

## Configuration

### Config

`Config` manages user preferences and version configuration stored in `config.json`:

```typescript
// Load config (creates defaults if missing)
const config = await configService.load();
// Returns: { agent: "claude" | "opencode" | null, versions: { ... } }

// Update agent selection
await configService.update({ agent: "claude" });

// Config is validated on load - invalid JSON returns defaults with warning
```

**Key behaviors:**

- `load()` creates file with defaults if missing
- `update()` merges changes with existing config
- Invalid JSON is handled gracefully (returns defaults, logs warning)
- Uses `FileSystemBoundary` for I/O (per External System Access Rules)

**Config file location:** `{dataRootDir}/config.json`

**Testing with FileSystemMock:**

```typescript
const mock = createFileSystemMock({
  entries: {
    "/data/config.json": file('{"agent": "claude"}'),
  },
});
const service = new Config(new Path("/data/config.json"), mock, logger);
const config = await service.load();
expect(config.agent).toBe("claude");
```

---

## Mock Factories Reference

All paths below are relative to `src/boundaries/`.

### Platform Layer Mocks

| Interface            | Mock Factory                   | Location                                   |
| -------------------- | ------------------------------ | ------------------------------------------ |
| `ArchiveExtractor`   | `createArchiveExtractorMock()` | `platform/archive-extractor.state-mock.ts` |
| `FileSystemBoundary` | `createFileSystemMock()`       | `platform/filesystem.state-mock.ts`        |
| `HttpClient`         | `createMockHttpClient()`       | `platform/http-client.state-mock.ts`       |
| `PortManager`        | `createPortManagerMock()`      | `platform/port-manager.state-mock.ts`      |
| `ProcessRunner`      | `createMockProcessRunner()`    | `platform/process.state-mock.ts`           |
| `DatabaseBoundary`   | `createMockDatabaseBoundary()` | `platform/database.test-utils.ts`          |
| `PathProvider`       | `createMockPathProvider()`     | `platform/path-provider.test-utils.ts`     |

### Shell Layer Mocks

| Interface                | Mock Factory                         | Location                              |
| ------------------------ | ------------------------------------ | ------------------------------------- |
| `DialogBoundary`         | `createBehavioralDialogBoundary()`   | `shell/dialog.test-utils.ts`          |
| `ImageBoundary`          | `createImageBoundaryMock()`          | `shell/image.state-mock.ts`           |
| `AppBoundary`            | `createAppBoundaryMock()`            | `shell/app.state-mock.ts`             |
| `WindowBoundary`         | `createWindowBoundaryMock()`         | `shell/window.state-mock.ts`          |
| `ViewBoundary`           | `createViewBoundaryMock()`           | `shell/view.state-mock.ts`            |
| `SessionBoundary`        | `createSessionBoundaryMock()`        | `shell/session.state-mock.ts`         |
| `OsNotificationBoundary` | `createOsNotificationBoundaryMock()` | `shell/os-notification.state-mock.ts` |

### Domain Mocks

| Interface    | Mock Factory            | Location                    |
| ------------ | ----------------------- | --------------------------- |
| `IGitClient` | `createMockGitClient()` | `git/git-client.state-mock` |

**Git client mock example:**

```typescript
import { createMockGitClient } from "./git/git-client.state-mock";

const fs = createFileSystemMock();
const mock = createMockGitClient({
  // Holds each worktree's git directory (where workspace metadata files live)
  fileSystem: fs,
  repositories: {
    "/project": {
      branches: ["main", "feature-x"],
      remoteBranches: ["origin/main"],
      remotes: ["origin"],
      worktrees: [
        { name: "feature-x", path: "/workspaces/feature-x", branch: "feature-x", isDirty: true },
      ],
      branchConfigs: { "feature-x": { remote: "origin" } },
      mainIsDirty: false,
      currentBranch: "main",
    },
  },
});

// Mutations update state
await mock.createBranch(new Path("/project"), "feature-y", "main");
expect(mock).toHaveBranch("/project", "feature-y");

// Custom matchers
expect(mock).toHaveWorktree("/project", "/workspaces/feature-x");
expect(mock).toHaveBranchConfig("/project", "feature-x", "remote", "origin");
```
