// Sample workflow for the Resonate WASM-exec transport.
//
// Build:
//   npm run example:build
//
// Output:
//   example/greeter/build/greeter.wasm

import { JSON } from "json-as";
import { Resonate } from "../../assembly/resonate";
import { Context } from "../../assembly/context";

@json class GreetInput  { name: string = ""; }
@json class GreetOutput { greeting: string = ""; }

// "greet" — one durable local step.
//
// args: a plain string (the name), passed through `resonate invoke --arg <name>`.
// returns: the greeting string, which becomes the resolved promise value.
//
// Behavior:
//   1. ctx.run creates a child promise (counter 0 → "<rootId>.0").
//   2. First time through: body executes, settle_promise stores the JSON result.
//   3. On replay (e.g. after server restart): the cached value is returned and
//      the body never runs again.
Resonate.register("greet", (ctx: Context, name: string): string => {
  const input = new GreetInput();
  input.name = name;

  const out = ctx.run<GreetInput, GreetOutput>(
    (_c: Context, a: GreetInput): GreetOutput => {
      const r = new GreetOutput();
      r.greeting = "Hello, " + a.name + "!";
      return r;
    },
    input,
  );

  return out.greeting;
});

// Single entry point. The host calls this to start or resume the workflow.
export function execute(name: string, rootId: string, args: string): string {
  return Resonate.execute(name, rootId, args);
}
