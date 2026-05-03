import { Context } from "./context";

// ---------------------------------------------------------------------------
// Resonate — static workflow registry
// ---------------------------------------------------------------------------

// The function type for registered workflow handlers.
type WorkflowFn = (ctx: Context, args: string) => string;

export class Resonate {
  // Static map from workflow name to handler. Populated at module
  // instantiation time via top-level register() calls in index.ts.
  private static registry: Map<string, WorkflowFn> = new Map<string, WorkflowFn>();

  // Register a workflow function under the given name.
  static register(name: string, fn: WorkflowFn): void {
    Resonate.registry.set(name, fn);
  }

  // Internal entry point called by the exported `execute` function.
  // Looks up the workflow by name, constructs a root Context, and runs it.
  static execute(name: string, rootId: string, args: string): string {
    if (!Resonate.registry.has(name)) {
      abort("error:unknown workflow '" + name + "'", "resonate.ts", 0, 0);
      return ""; // unreachable
    }
    const fn = Resonate.registry.get(name);
    const ctx = new Context(rootId);
    return fn(ctx, args);
  }
}
