import { redirect } from "next/navigation";
import { hasCredentials } from "@/lib/env";

// The redirect depends on the runtime environment — a static build would bake
// the decision made at build time (e.g. always /setup if built without creds).
export const dynamic = "force-dynamic";

export default function Home() {
  if (!hasCredentials()) {
    redirect("/setup");
  }
  redirect("/dashboard");
}
