import { JSON } from "json-as";
import { Resonate } from "./resonate";
import { Context } from "./context";

// ---------------------------------------------------------------------------
// Typed data classes for JSON serialization
// ---------------------------------------------------------------------------

@json class GreetInput  { name: string = "" }
@json class GreetOutput { msg:  string = "" }

@json class DeepResult  { value: string = "" }

// ---------------------------------------------------------------------------
// Workflow registrations (run at module instantiation time)
// ---------------------------------------------------------------------------

// 1. Simple linear workflow — rpc then local run.
//    Invocation 1: suspends on r1.0 (getName pending).
//    Invocation 2: replays getName → "Alice", executes format run, returns "Hello, Alice".
Resonate.register("greet", (ctx: Context, args: string): string => {
  const name = ctx.rpc("getName", args);          // counter 0 → "r1.0"
  const input = new GreetInput();
  input.name = name;
  const out = ctx.run<GreetInput, GreetOutput>(   // counter 1 → "r1.1"
    (c: Context, a: GreetInput): GreetOutput => {
      const r = new GreetOutput();
      r.msg = "Hello, " + a.name;
      return r;
    },
    input
  );
  return out.msg;
});

// 2. Nested run — outer run containing an inner run.
//    Invocation 1: both pending, executes both bodies, returns "deep".
//    Invocation 2 (replay): outer resolved → returns "deep" without entering body.

function innerBody(_ctx: Context, _args: DeepResult): DeepResult {
  const r = new DeepResult();
  r.value = "deep";
  return r;
}

function outerBody(ctx: Context, _args: DeepResult): DeepResult {
  return ctx.run<DeepResult, DeepResult>(innerBody, new DeepResult()); // counter 0 on child → "r1.0.0"
}

Resonate.register("nested", (ctx: Context, _args: string): string => {
  const r = ctx.run<DeepResult, DeepResult>(outerBody, new DeepResult()); // counter 0 → "r1.0"
  return r.value;
});

// 3. Multi-step pipeline — two sequential rpcs.
//    Invocation 1: r1.0 pending → suspend.
//    Invocation 2: r1.0 resolved, r1.1 pending → suspend.
//    Invocation 3: both resolved → returns "y".
Resonate.register("pipeline", (ctx: Context, args: string): string => {
  const a = ctx.rpc("stepA", args);  // counter 0 → "r1.0"
  const b = ctx.rpc("stepB", a);    // counter 1 → "r1.1"
  return b;
});

// ---------------------------------------------------------------------------
// Exported entry point
// ---------------------------------------------------------------------------

// The host calls this function to start or resume a workflow execution.
// On completion it returns the workflow's return value.
// On suspension it never returns (calls abort instead).
export function execute(name: string, rootId: string, args: string): string {
  return Resonate.execute(name, rootId, args);
}
