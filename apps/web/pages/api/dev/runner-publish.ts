// User intent: PUBLISH must only ever be reachable from this PC. Pages Router API routes expose the real
// socket address (App Router handlers do not), so this thin adapter feeds it to lib/runnerPublish.
import type { NextApiRequest, NextApiResponse } from "next";
import { defaultPublishDeps, handlePublish } from "@/lib/runnerPublish";

export const config = { api: { bodyParser: { sizeLimit: "1kb" } } };

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const result = await handlePublish(
    { method: req.method ?? "GET", remoteAddress: req.socket.remoteAddress, headers: req.headers, body: req.body },
    defaultPublishDeps(),
  );
  res.setHeader("cache-control", "no-store");
  res.status(result.status).json(result.json);
}
