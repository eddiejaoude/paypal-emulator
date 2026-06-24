import { redirect } from "next/navigation";
import { hasCredentials } from "@/lib/env";

export default function Home() {
  if (!hasCredentials()) {
    redirect("/setup");
  }
  redirect("/dashboard");
}
