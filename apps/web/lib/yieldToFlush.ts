// User intent: let the server flush a page's first-paint shell before slow
// synchronous work (reading the runs dir, a 65 MB transcript) inside a Suspense
// child, which otherwise runs in the same tick and holds the whole response back.
export const yieldToFlush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
