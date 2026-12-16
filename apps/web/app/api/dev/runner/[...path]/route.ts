import { proxyRunner } from "@/lib/runnerProxy";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path: string[] }> };

async function handle(req: Request, context: Context) {
  const { path } = await context.params;
  return proxyRunner(req, path);
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
