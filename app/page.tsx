import { redirect } from "next/navigation";

/**
 * Offline-first landing: Studio always opens on the dashboard. With no
 * credentials it runs against the built-in emulator with sample data — the
 * offline banner points to Connect and Settings for next steps. The /setup
 * credential wizard stays available at /setup and via Settings → "Re-run
 * setup"; it is no longer a gate in front of the product.
 */
export default function Home() {
  redirect("/dashboard");
}
