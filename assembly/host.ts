// Host ABI — import declarations.
// These functions are provided by the host environment at runtime.

@external("host", "create_promise")
export declare function create_promise(id: string, func: string, args: string): string;
// Returns a JSON object:
//   { "kind": "success", "value": "<v>" }  if the promise is already resolved
//   { "kind": "success" }                  if the promise is pending (no value yet)
//   { "kind": "failure" }                  on a platform error
// func + args are non-empty only for rpc; they are empty strings for run.

@external("host", "settle_promise")
export declare function settle_promise(id: string, value: string): void;
// Called by the SDK after a local `run` body completes to persist the result.
