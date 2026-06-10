import { create_promise, settle_promise } from "./host";
import { JSON } from "json-as";

// ---------------------------------------------------------------------------
// JSON response parsing helpers
// ---------------------------------------------------------------------------
// The host returns a minimal JSON string from create_promise. We avoid pulling
// in a full JSON library and instead use inexpensive string-inclusion checks. The
// two shapes we need to distinguish are:
//
//   { "kind": "failure" }
//   { "kind": "success" }                    ← pending (no "value" key)
//   { "kind": "success", "value": "<v>" }    ← resolved
//
// We detect "failure" first, then look for the presence of a "value" key to
// decide resolved-vs-pending, and finally extract the value string.

function isFailure(json: string): bool {
  return json.includes('"kind":"failure"') || json.includes('"kind": "failure"');
}

function hasValue(json: string): bool {
  return json.includes('"value"');
}

// Extract the string after the first `"value":"` up to the closing `"`.
// Handles both `"value":"v"` and `"value": "v"` (with or without space after colon).
// This is intentionally minimal; the host is expected to emit well-formed output.
function extractValue(json: string): string {
  // Find the "value" key.
  let keyIdx = json.indexOf('"value"');
  if (keyIdx < 0) return "";

  // Advance past the key, the colon, and optional whitespace to the opening quote.
  let pos = keyIdx + 7; // skip `"value"`
  while (pos < json.length && (json.charCodeAt(pos) === 32 || json.charCodeAt(pos) === 58)) {
    pos++; // skip ' ' and ':'
  }
  if (pos >= json.length || json.charCodeAt(pos) !== 34 /* " */) return "";
  pos++; // skip opening quote

  // Collect characters until the closing quote, handling backslash escapes.
  let result = "";
  while (pos < json.length) {
    const ch = json.charCodeAt(pos);
    if (ch === 92 /* \ */) {
      pos++;
      if (pos < json.length) {
        const esc = json.charCodeAt(pos);
        if (esc === 110 /* n */) { result += "\n"; }
        else if (esc === 116 /* t */) { result += "\t"; }
        else if (esc === 114 /* r */) { result += "\r"; }
        else { result += String.fromCharCode(esc); }
        pos++;
      }
    } else if (ch === 34 /* " */) {
      break; // closing quote
    } else {
      result += String.fromCharCode(ch);
      pos++;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

export class Context {
  private id: string;
  private counter: i32;

  constructor(id: string) {
    this.id = id;
    this.counter = 0;
  }

  // Derive the next child ID and advance the counter.
  private nextChildId(): string {
    const childId = this.id + "." + this.counter.toString();
    this.counter++;
    return childId;
  }

  // -------------------------------------------------------------------------
  // run — local durable step
  // -------------------------------------------------------------------------
  run<A, R>(fn: (ctx: Context, args: A) => R, args: A): R {
    const childId = this.nextChildId();
    const response = create_promise(childId, "", "");

    if (isFailure(response)) {
      // Platform error — abort unconditionally. The host distinguishes this
      // from a suspension because the message does NOT start with "suspend:".
      abort("error:create_promise failed for " + childId, "context.ts", 0, 0);
      // unreachable; AS requires a return here to satisfy type checking:
      return changetype<R>(0);
    }

    if (hasValue(response)) {
      // Promise already resolved — replay the cached JSON value, skip the body.
      return JSON.parse<R>(extractValue(response));
    }

    // Promise is pending — execute the body with a child context, then settle.
    const childCtx = new Context(childId);
    const result = fn(childCtx, args);
    settle_promise(childId, JSON.stringify<R>(result));
    return result;
  }

  // -------------------------------------------------------------------------
  // rpc — remote durable step
  // -------------------------------------------------------------------------
  rpc(func: string, args: string): string {
    const childId = this.nextChildId();
    const response = create_promise(childId, func, args);

    if (isFailure(response)) {
      abort("error:create_promise failed for " + childId, "context.ts", 0, 0);
      return "";
    }

    if (hasValue(response)) {
      // Promise already resolved — return the cached value.
      return extractValue(response);
    }

    // Promise is pending — suspend. This abort is uncatchable by user code.
    // The host identifies it as a suspension because the message starts with
    // "suspend:".
    abort("suspend:" + childId, "context.ts", 0, 0);
    // unreachable:
    return "";
  }
}
