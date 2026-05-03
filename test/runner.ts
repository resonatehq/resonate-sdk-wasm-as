/**
 * Phase 2 test runner.
 *
 * Strategy:
 *   - Load and compile the wasm bytes once at startup.
 *   - For each `execute` call, instantiate fresh (per spec: "module is
 *     instantiated fresh on re-invocation").
 *   - Use @assemblyscript/loader for string interop.
 */

import { readFileSync } from "fs";
import { instantiate } from "@assemblyscript/loader";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ResonateExports extends WebAssembly.Exports {
  execute(namePtr: number, rootIdPtr: number, argsPtr: number): number;
  __getString(ptr: number): string;
  __newString(str: string): number;
  __pin(ptr: number): number;
  __unpin(ptr: number): void;
}

interface CallRecord {
  kind: "create_promise" | "settle_promise";
  args: string[];
}

class SuspendError extends Error {
  readonly suspendId: string;
  constructor(id: string) {
    super("suspend:" + id);
    this.suspendId = id;
    this.name = "SuspendError";
  }
}

// ---------------------------------------------------------------------------
// Load and compile wasm once
// ---------------------------------------------------------------------------

const wasmBytes = readFileSync(
  new URL("../build/resonate.wasm", import.meta.url)
);
const wasmModule = await WebAssembly.compile(wasmBytes);

// ---------------------------------------------------------------------------
// execute helper: instantiate fresh, run one invocation
// ---------------------------------------------------------------------------

interface ExecuteResult {
  value: string | null;   // null when suspended
  suspended: string | null;
  calls: CallRecord[];
}

async function invokeExecute(
  name: string,
  rootId: string,
  args: string,
  resolved: Map<string, string>
): Promise<ExecuteResult> {
  const calls: CallRecord[] = [];

  // We need a two-pass approach because __newString / __getString require the
  // exports to already exist. We do this by lazily capturing exports after
  // instantiation via a shared ref.
  let exports!: ResonateExports;

  function readStr(ptr: number): string {
    return exports.__getString(ptr);
  }

  function writeStr(str: string): number {
    return exports.__newString(str);
  }

  const imports = {
    host: {
      create_promise(idPtr: number, funcPtr: number, argsPtr: number): number {
        const id   = readStr(idPtr);
        const func = readStr(funcPtr);
        const a    = readStr(argsPtr);
        calls.push({ kind: "create_promise", args: [id, func, a] });

        let responseStr: string;
        if (resolved.has(id)) {
          const val = resolved.get(id)!;
          // JSON-escape the stored value so it is safe inside the "value" string field.
          const escaped = val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          responseStr = `{"kind":"success","value":"${escaped}"}`;
        } else {
          responseStr = `{"kind":"success"}`;
        }

        return writeStr(responseStr);
      },

      settle_promise(idPtr: number, valuePtr: number): void {
        const id    = readStr(idPtr);
        const value = readStr(valuePtr);
        calls.push({ kind: "settle_promise", args: [id, value] });
      },
    },

    env: {
      abort(msgPtr: number, _filePtr: number, _line: number, _col: number): void {
        const msg = exports.__getString(msgPtr);
        if (msg.startsWith("suspend:")) {
          throw new SuspendError(msg.slice("suspend:".length));
        }
        throw new Error("wasm abort: " + msg);
      },
    },
  };

  const { exports: rawExports } = await instantiate(wasmModule, imports);
  exports = rawExports as unknown as ResonateExports;

  // Pin input strings so GC doesn't collect them between __newString and use.
  const namePtr   = exports.__pin(exports.__newString(name));
  const rootIdPtr = exports.__pin(exports.__newString(rootId));
  const argsPtr   = exports.__pin(exports.__newString(args));

  try {
    const resultPtr = exports.execute(namePtr, rootIdPtr, argsPtr);
    const value = exports.__getString(resultPtr);
    return { value, suspended: null, calls };
  } catch (err) {
    if (err instanceof SuspendError) {
      return { value: null, suspended: err.suspendId, calls };
    }
    throw err;
  } finally {
    exports.__unpin(namePtr);
    exports.__unpin(rootIdPtr);
    exports.__unpin(argsPtr);
  }
}

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`  PASS  ${message}`);
    passed++;
  } else {
    console.error(`  FAIL  ${message}`);
    failed++;
  }
}

function assertEq<T>(actual: T, expected: T, message: string): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  PASS  ${message} (got ${JSON.stringify(actual)})`);
    passed++;
  } else {
    console.error(
      `  FAIL  ${message}\n         expected: ${JSON.stringify(expected)}\n         actual:   ${JSON.stringify(actual)}`
    );
    failed++;
  }
}

// ---------------------------------------------------------------------------
// Test 1: greet
// ---------------------------------------------------------------------------

console.log("\n=== Test 1: greet ===");
{
  const resolved = new Map<string, string>();

  // Invocation 1
  const inv1 = await invokeExecute("greet", "r1", "42", resolved);
  assertEq(inv1.suspended, "r1.0", "inv1: suspended on r1.0");
  assertEq(
    inv1.calls,
    [{ kind: "create_promise", args: ["r1.0", "getName", "42"] }],
    "inv1: calls sequence"
  );

  // Resolve r1.0, then re-invoke
  resolved.set("r1.0", "Alice");
  const inv2 = await invokeExecute("greet", "r1", "42", resolved);
  assertEq(inv2.value, "Hello, Alice", "inv2: return value");
  assertEq(
    inv2.calls,
    [
      { kind: "create_promise", args: ["r1.0", "getName", "42"] },
      { kind: "create_promise", args: ["r1.1", "", ""] },
      { kind: "settle_promise", args: ["r1.1", '{"msg":"Hello, Alice"}'] },
    ],
    "inv2: calls sequence"
  );
}

// ---------------------------------------------------------------------------
// Test 2: nested
// ---------------------------------------------------------------------------

console.log("\n=== Test 2: nested ===");
{
  const resolved = new Map<string, string>();

  // Invocation 1 — nothing pre-resolved; both bodies execute
  const inv1 = await invokeExecute("nested", "r1", "", resolved);
  assertEq(inv1.value, "deep", "inv1: return value");
  assertEq(inv1.suspended, null, "inv1: not suspended");

  // Calls in order: create r1.0, create r1.0.0, settle r1.0.0, settle r1.0
  assertEq(
    inv1.calls,
    [
      { kind: "create_promise", args: ["r1.0", "", ""] },
      { kind: "create_promise", args: ["r1.0.0", "", ""] },
      { kind: "settle_promise", args: ["r1.0.0", '{"value":"deep"}'] },
      { kind: "settle_promise", args: ["r1.0", '{"value":"deep"}'] },
    ],
    "inv1: calls sequence"
  );

  // Invocation 2 — outer pre-resolved with its JSON value; body never enters, settle never called
  resolved.set("r1.0", '{"value":"deep"}');
  const inv2 = await invokeExecute("nested", "r1", "", resolved);
  assertEq(inv2.value, "deep", "inv2: return value");
  assertEq(
    inv2.calls,
    [{ kind: "create_promise", args: ["r1.0", "", ""] }],
    "inv2: only outer create_promise called (body skipped)"
  );
}

// ---------------------------------------------------------------------------
// Test 3: pipeline
// ---------------------------------------------------------------------------

console.log("\n=== Test 3: pipeline ===");
{
  const resolved = new Map<string, string>();

  // Invocation 1 — r1.0 pending → suspend
  const inv1 = await invokeExecute("pipeline", "r1", "42", resolved);
  assertEq(inv1.suspended, "r1.0", "inv1: suspended on r1.0");
  assertEq(
    inv1.calls,
    [{ kind: "create_promise", args: ["r1.0", "stepA", "42"] }],
    "inv1: calls sequence"
  );

  // Invocation 2 — r1.0 resolved, r1.1 pending → suspend
  resolved.set("r1.0", "x");
  const inv2 = await invokeExecute("pipeline", "r1", "42", resolved);
  assertEq(inv2.suspended, "r1.1", "inv2: suspended on r1.1");
  assertEq(
    inv2.calls,
    [
      { kind: "create_promise", args: ["r1.0", "stepA", "42"] },
      { kind: "create_promise", args: ["r1.1", "stepB", "x"] },
    ],
    "inv2: calls sequence"
  );

  // Invocation 3 — both resolved → returns "y"
  resolved.set("r1.1", "y");
  const inv3 = await invokeExecute("pipeline", "r1", "42", resolved);
  assertEq(inv3.value, "y", "inv3: return value");
  assertEq(inv3.suspended, null, "inv3: not suspended");
  assertEq(
    inv3.calls,
    [
      { kind: "create_promise", args: ["r1.0", "stepA", "42"] },
      { kind: "create_promise", args: ["r1.1", "stepB", "x"] },
    ],
    "inv3: calls sequence"
  );
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n=== Summary: ${passed} passed, ${failed} failed ===\n`);
if (failed > 0) {
  process.exit(1);
}
