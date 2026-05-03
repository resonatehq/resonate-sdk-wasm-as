# Resonate SDK — AssemblyScript / WASM

## Overview

A synchronous durable-execution SDK for AssemblyScript. No async/await. The module is a stateless replay engine: the host owns all durable state; the SDK re-executes workflow code on each invocation, replaying resolved steps and suspending on pending ones.

---

## Host ABI

### Imports (host → wasm)

```ts
@external("host", "create_promise")
declare function create_promise(id: string, func: string, args: string): string;
// Returns a JSON object: { "kind": "success", "value": "<v>" } if resolved,
//                        { "kind": "success" }                 if pending,
//                        { "kind": "failure" }                 on platform error.
// func + args are non-empty only for rpc; empty for run.
// The SDK aborts on failure; platform errors are never surfaced to user code.

@external("host", "settle_promise")
declare function settle_promise(id: string, value: string): void;
```

### Exports (wasm → host)

```ts
export function execute(name: string, rootId: string, args: string): string;
// Single entry point. Host calls this to start or resume a workflow.
// Returns the workflow's return value on completion.
// On suspension: never returns (aborts instead).
```

`abort` is used for suspension; the host's `abort` import must distinguish suspension from errors via the `"suspend:"` prefix (see below).

---

## SDK

### `Resonate` (static registry)

```ts
Resonate.register(name: string, fn: (ctx: Context, args: string) => string): void
```

Register a workflow function by name. Called at module top-level (runs during instantiation).

```ts
// internal — called by the execute export
Resonate.execute(name: string, rootId: string, args: string): string
```

### `Context`

```ts
ctx.run<A, R>(fn: (ctx: Context, args: A) => R, args: A): R
```

`A` and `R` must be `@json`-decorated classes (via `as-json`). `A` is passed locally to the body — never serialized. `R` is JSON-serialized for `settle_promise` and deserialized on replay.

Local durable step.
1. Derives child ID: `<parentId>.<counter>`, then increments counter.
2. Calls `create_promise(childId, "", "")`.
3. On `failure`: `abort`.
4. On `success` with value: return `JSON.parse<R>(value)`, skip body.
5. On `success` without value (pending): execute `fn(new Context(childId), args)`, call `settle_promise(childId, JSON.stringify(result))`, return result.

```ts
ctx.rpc(func: string, args: string): string
```

Remote durable step.
1. Derives child ID: `<parentId>.<counter>`, then increments counter.
2. Calls `create_promise(childId, func, args)`.
3. On `failure`: `abort`.
4. On `success` with value: return cached value.
5. On `success` without value (pending): `abort("suspend:" + childId)` — never returns.

### Child ID scheme

IDs are assigned purely by position in the call tree. Users do not name steps.

- Root promise ID is supplied by the host as `rootId`.
- Each `run` or `rpc` call on a context gets the next integer suffix: `<parentId>.0`, `<parentId>.1`, …
- The child context passed into a `run` body has its own counter starting at 0, so its children are `<stepId>.0`, `<stepId>.1`, …

---

## Suspension

`abort("suspend:<childId>")` is the suspension mechanism. It is uncatchable by user code in AS. The host's `abort` handler must:

- If message starts with `"suspend:"` → treat as suspension event (park the invocation, re-invoke when the target promise resolves).
- Otherwise → treat as a real error.

On re-invocation the module is instantiated fresh; replay proceeds from the top of the workflow function.

---

## Acceptance Criteria

### 1. Simple linear workflow

```ts
@json class GreetInput  { name: string = "" }
@json class GreetOutput { msg:  string = "" }

Resonate.register("greet", (ctx, args) => {
  const name = ctx.rpc("getName", args);                    // counter 0 → id "r1.0"
  const input = new GreetInput(); input.name = name;
  const out = ctx.run<GreetInput, GreetOutput>((c, a) => { // counter 1 → id "r1.1"
    const r = new GreetOutput(); r.msg = "Hello, " + a.name; return r;
  }, input);
  return out.msg;
});
```

**Invocation 1** (`rootId = "r1"`, `args = "42"`):
- `create_promise("r1.0", "getName", "42")` → `""` (pending)
- `abort("suspend:r1.0")` — host parks

**Invocation 2** (promise `r1.0` resolves to `"Alice"`):
- `create_promise("r1.0", "getName", "42")` → `"Alice"` (replay)
- `create_promise("r1.1", "", "")` → `""` (pending, new local step)
- Executes body → `GreetOutput { msg: "Hello, Alice" }`
- `settle_promise("r1.1", '{"msg":"Hello, Alice"}')` (JSON-serialized)
- Returns `"Hello, Alice"` (caller extracts `.msg`)

---

### 2. Nested `run`

```ts
Resonate.register("nested", (ctx, args) => {
  return ctx.run((c) =>       // "r1.0"
    c.run((cc) => "deep")     // "r1.0.0"
  );
});
```

**Invocation 1**:
- `create_promise("r1.0", "", "")` → `""` → executes outer body
- `create_promise("r1.0.0", "", "")` → `""` → executes inner body → `"deep"`
- `settle_promise("r1.0.0", "deep")`
- `settle_promise("r1.0", "deep")`
- Returns `"deep"`

**Invocation 2** (replay — both promises resolved):
- `create_promise("r1.0", ...)` → `"deep"`, `create_promise("r1.0.0", ...)` never called.
- Returns `"deep"` immediately.

---

### 3. Multi-step with mid-workflow suspension

```ts
Resonate.register("pipeline", (ctx, args) => {
  const a = ctx.rpc("stepA", args);   // "r1.0"
  const b = ctx.rpc("stepB", a);      // "r1.1"
  return b;
});
```

**Invocation 1**: `r1.0` pending → `abort("suspend:r1.0")`.  
**Invocation 2** (`r1.0` = `"x"`): `r1.0` resolved → replay; `r1.1` pending → `abort("suspend:r1.1")`.  
**Invocation 3** (`r1.1` = `"y"`): both resolved → returns `"y"`.

---

## Dependencies

- `assemblyscript` — AS compiler
- `as-json` — JSON serialization for `@json`-decorated AS classes (used by `ctx.run`)
- `@assemblyscript/loader` — string interop in the TypeScript test shell

## Test Shell

The acceptance criteria are validated via a TypeScript test shell. The shell instantiates the `.wasm` module, implements `create_promise` and `settle_promise` as in-memory JS functions, drives repeated `execute` calls, and asserts on the final return value and the sequence of host calls made.

---

## Non-goals

- No async/await, no JSPI, no stack switching.
- No user-visible errors. Platform errors from `create_promise` cause an `abort`; they are never surfaced to workflow code.
- No concurrency (sequential steps only).
- Task management is handled externally by the host; the SDK does not schedule or queue work.
