# resonate-sdk-wasm-as

A synchronous, durable-execution SDK for [AssemblyScript](https://www.assemblyscript.org/), designed to run inside the Resonate Server's `wasm-exec` transport.

The SDK is a stateless replay engine. The Resonate Server owns all durable state; the SDK re-executes a workflow from the top on every invocation, replaying steps that already resolved and suspending on the next pending one.

```
┌─────────────────┐  invoke (HTTP)  ┌────────────────────┐
│ resonate CLI /  │ ─────────────►  │  Resonate Server   │
│ HTTP client     │                 │  (exec-wasm branch)│
└─────────────────┘                 │                    │
                                    │  wasm-exec         │ instantiate +
                                    │  transport         │ ──────► call execute(...)
                                    └─────────┬──────────┘                │
                                              │ host.create_promise       │
                                              │ host.settle_promise       │
                                              ▼                           │
                                    ┌────────────────────┐                │
                                    │  greeter.wasm      │ ◄──────────────┘
                                    │  (this SDK +       │
                                    │   user workflow)   │
                                    └────────────────────┘
```

---

## How the WASM-exec transport works

The `wasm-exec` transport is the bridge between the server and an AssemblyScript workflow module. Source: [`resonate/src/transport/transport_exec_wasm.rs`](https://github.com/resonatehq/resonate/blob/exec-wasm/src/transport/transport_exec_wasm.rs) on the `exec-wasm` branch.

### Address scheme

A workflow promise carries a delivery target tag, e.g. `wasm:///greeter.wasm`. The path is resolved relative to the configured `transports.wasm_exec.root_dir`.

### Flow

1. A client creates a durable promise with `resonate:target = wasm:///<module>.wasm` and a base64-encoded `param.data` of the form:

   ```json
   { "func": "greet", "args": ["Alice"], "version": 1 }
   ```

   Only the first element of `args` is forwarded to the workflow (and only if it's a string).

2. The transport's message loop picks the promise up, resolves the wasm path, and:
   - Acquires a task lease (so that only one worker runs the workflow at a time).
   - Loads / compiles the module (with an LRU cache).
   - Instantiates a fresh wasmtime instance — every invocation gets a fresh instance.
   - Writes the AS-encoded strings (`func`, `rootId`, `args`) into wasm memory.
   - Calls `execute(name: i32, rootId: i32, args: i32) -> i32`.
   - Spawns a background heartbeat that refreshes the lease while the call is running.

3. Inside the wasm module, the user's workflow runs. Every `ctx.run` / `ctx.rpc` call traps out to the host:
   - `host.create_promise(id, func, args)` — maps to `task_fence_create`. Returns JSON to the guest:
     - `{"kind":"success","value":"<v>"}` if the child is already resolved (replay).
     - `{"kind":"success"}` if the child is pending (first run).
   - `host.settle_promise(id, value)` — maps to `task_fence_settle`. Resolves the local-step's promise with the JSON-serialized result.

4. Termination paths:
   - **Returns normally** → host reads the AS string at the returned pointer and resolves the parent promise.
   - **Aborts with `"suspend:<childId>"`** → host calls `task_suspend` to park the workflow until the named child resolves; the workflow will be re-invoked from the top.
   - **Aborts with anything else** → host rejects the parent promise with the message.

### Replay semantics

Because the wasm instance is thrown away after every `execute`, durability is achieved by replay:

- On re-invocation, the workflow runs again from the beginning.
- Every `ctx.run` and `ctx.rpc` consults `create_promise` against the same deterministic child ID (`<rootId>.0`, `<rootId>.1`, …).
- Children that already resolved short-circuit with their cached value, so user code re-derives the same intermediate values without re-running side effects.

### Host ABI summary

| Direction        | Symbol                                | Purpose |
|------------------|---------------------------------------|---------|
| host → wasm      | `execute(namePtr, rootIdPtr, argsPtr) -> resultPtr` | Single entry point. |
| wasm → host      | `host.create_promise(id, func, args) -> jsonStr`    | Create / read a child step. |
| wasm → host      | `host.settle_promise(id, value)`                    | Resolve a local-step promise. |
| wasm → host      | `env.abort(msgPtr, filePtr, line, col)`             | Suspend (`"suspend:<id>"`) or fail. |

Strings use AssemblyScript's UTF-16 layout (`u32` byte length at `ptr-4`, code units at `ptr`). The host helpers `__new`, `__pin`, and `memory` exports are required (`--exportRuntime` in `asconfig.json`).

---

## Repository layout

```
.
├── assembly/             # SDK source (AssemblyScript)
│   ├── context.ts        # Context with run/rpc
│   ├── host.ts           # @external host imports
│   ├── resonate.ts       # static workflow registry
│   └── index.ts          # SDK self-test entry (used by `npm test`)
├── build/                # Compiled SDK self-test wasm
├── example/
│   └── greeter/          # ★ Sample workflow for the wasm-exec transport
│       ├── index.ts
│       ├── asconfig.json
│       └── build/        # greeter.wasm output (after npm run example:build)
└── test/runner.ts        # in-memory test harness for the SDK
```

---

## Running the example end-to-end

The example is a one-step durable workflow:

```ts
// example/greeter/index.ts
Resonate.register("greet", (ctx, name) => {
  const out = ctx.run<GreetInput, GreetOutput>(
    (_c, a) => { const r = new GreetOutput(); r.greeting = "Hello, " + a.name + "!"; return r; },
    { name },
  );
  return out.greeting;
});
```

Calling it:

```
resonate invoke greet-1 --func greet --arg Alice --target wasm:///greeter.wasm
```

Resolves the `greet-1` promise to `Hello, Alice!`. The intermediate step is durably recorded as a child promise `greet-1.0` with JSON value `{"greeting":"Hello, Alice!"}`.

### Prerequisites

- Node.js ≥ 18 (the SDK build uses AssemblyScript ≥ 0.27).
- A Rust toolchain (only needed if you build the server from source).
- `git`.

### Step 1 — Clone and build the SDK example wasm

```bash
git clone https://github.com/resonatehq/resonate-sdk-wasm-as.git
cd resonate-sdk-wasm-as

npm install
npm run example:build
```

This produces `example/greeter/build/greeter.wasm`. Confirm it exists:

```bash
ls -lh example/greeter/build/greeter.wasm
```

### Step 2 — Get the Resonate Server (exec-wasm branch)

The wasm-exec transport currently lives on the `exec-wasm` branch.

```bash
git clone --branch exec-wasm https://github.com/resonatehq/resonate.git resonate-server
cd resonate-server
cargo build --release
```

The binary lands at `target/release/resonate`.

### Step 3 — Start the server with wasm-exec enabled

In a new terminal, **from the repo root of `resonate-sdk-wasm-as`**, point the server's wasm root at the example build directory:

```bash
WASM_ROOT="$(pwd)/example/greeter/build"

RESONATE_TRANSPORTS__WASM_EXEC__ENABLED=true \
RESONATE_TRANSPORTS__WASM_EXEC__ROOT_DIR="$WASM_ROOT" \
/path/to/resonate-server/target/release/resonate dev \
  --level info
```

Notes:
- `dev` uses an in-memory SQLite database — fine for demos.
- The server listens on port `8001` by default; pass `--server-port <n>` if it's taken.
- The server prints `WASM exec transport enabled root_dir=...` on startup. If you don't see that line, env vars aren't being picked up.

Leave this terminal running.

### Step 4 — Invoke the workflow

In another terminal, point the CLI at the same server and invoke `greet`:

```bash
SERVER=http://localhost:8001
RESONATE=/path/to/resonate-server/target/release/resonate

$RESONATE invoke greet-1 \
  --func greet \
  --arg Alice \
  --target "wasm:///greeter.wasm" \
  --server "$SERVER"
```

This returns the promise in `pending` state. The server's wasm-exec transport picks it up asynchronously. Within a few hundred milliseconds, fetch it again:

```bash
$RESONATE promises get greet-1 --server "$SERVER"
```

Expected output (abridged):

```json
{
  "promise": {
    "id": "greet-1",
    "state": "resolved",
    "value": { "data": "Hello, Alice!" }
  }
}
```

You can also inspect the durable child step:

```bash
$RESONATE promises get greet-1.0 --server "$SERVER"
# state=resolved, value.data='{"greeting":"Hello, Alice!"}'
```

### What just happened

1. `resonate invoke` POSTed `promise.create` with `param.data = base64('{"args":["Alice"],"func":"greet","version":1}')` and `tag.resonate:target = wasm:///greeter.wasm`.
2. The server's message loop saw the new promise, dispatched it through the transport dispatcher, which routed `wasm://` to the wasm-exec transport.
3. The transport resolved `wasm:///greeter.wasm` against `WASM_ROOT`, instantiated `greeter.wasm`, and called `execute("greet", "greet-1", "Alice")`.
4. Inside the workflow, `ctx.run` triggered `host.create_promise("greet-1.0", "", "")`. No prior result exists → host returned `{"kind":"success"}`. The body executed, producing `{greeting:"Hello, Alice!"}`. `host.settle_promise("greet-1.0", '{"greeting":"Hello, Alice!"}')` resolved the child.
5. `execute` returned `"Hello, Alice!"`. The transport called `task_fulfill` to resolve `greet-1`.

If you re-invoke with the same `id`, the existing resolved promise is returned immediately — that's durability.

---

## Modifying the example

The greeter is intentionally tiny so the build / run cycle is short:

1. Edit `example/greeter/index.ts`.
2. `npm run example:build`.
3. The server picks up the new wasm on next invocation (the LRU cache is keyed by absolute path; a rebuild changes the bytes but not the path, so an in-flight server may still serve a cached compile — restart the server after changes).

---

## Running the SDK self-tests

The SDK ships with an in-memory test harness that doesn't need a server:

```bash
npm run asbuild   # compiles assembly/index.ts → build/resonate.wasm
npm test          # runs test/runner.ts
```

Three workflows (`greet`, `nested`, `pipeline`) exercise the linear, nested, and multi-step suspension paths.

---

## Troubleshooting

- **`Address already in use`** — another `resonate` server is running. Pick a different `--server-port` (and `--observability-metrics-port 0` to skip the Prometheus listener).
- **`wasm-exec.enabled=true requires transports.wasm_exec.root_dir`** — `RESONATE_TRANSPORTS__WASM_EXEC__ROOT_DIR` is unset. Note the **double underscore** between path segments; `figment` uses `__` to mean nesting.
- **Promise stays `pending`** — check the server log for `wasm-exec:` lines. A missing module file shows up as `module not found`; a broken module produces `module instantiation failed`.
- **`module not found`** — the resolved path is `<root_dir>/<path-from-wasm:///>`. Confirm `ls $WASM_ROOT/greeter.wasm` works.

---

## Reference

- Server `exec-wasm` branch: <https://github.com/resonatehq/resonate/tree/exec-wasm>
- Transport implementation: [`src/transport/transport_exec_wasm.rs`](https://github.com/resonatehq/resonate/blob/exec-wasm/src/transport/transport_exec_wasm.rs)
- Config struct: [`src/config.rs` — `WasmExecConfig`](https://github.com/resonatehq/resonate/blob/exec-wasm/src/config.rs)
- AssemblyScript: <https://www.assemblyscript.org/>
- json-as: <https://github.com/JairusSW/as-json>
