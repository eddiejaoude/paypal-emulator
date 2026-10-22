import { NextResponse } from "next/server";
import {
  checkExampleStore,
  type ExampleStoreHealth,
} from "@/lib/example-store";
import { forbiddenTunnel } from "@/lib/request-origin";

/**
 * Whether the bundled example store answers on 127.0.0.1:2998. The sidebar
 * calls it on mount, again every 5s while the store does not answer and
 * every 30s once it does (useExampleStoreStatus,
 * components/layout/example-store-status.tsx), and says the store is not
 * running, and how to start it, while it does not answer (#1030).
 */
export async function GET(req: Request): Promise<Response> {
  const forbidden = forbiddenTunnel(req, "example store check");
  if (forbidden) return forbidden;

  return NextResponse.json<ExampleStoreHealth>(await checkExampleStore());
}
