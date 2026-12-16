// User intent: client-safe constant for the header the dev write routes demand, so browser CSRF (simple cross-origin POSTs) cannot write task files.
export const DEV_WRITE_HEADER = "x-bench-dev";
export const DEV_WRITE_HEADERS: Record<string, string> = { [DEV_WRITE_HEADER]: "1" };
