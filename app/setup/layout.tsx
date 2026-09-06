import { PreservedStateNotice } from "@/components/layout/preserved-state-notice";

/**
 * The first-run wizard's server half.
 *
 * `app/setup/page.tsx` is a Client Component (it holds the step the developer
 * is on), so it cannot ask the state store anything. This layout can, and
 * there is exactly one thing worth saying above the wizard: a developer whose
 * `state.json` was moved aside is looking at THIS page, with no other clue
 * that the file they are about to overwrite from here is not the only copy of
 * their credentials. See components/layout/preserved-state-notice.tsx.
 */
// The notice is read from the running process's state, so it must not be
// baked into the prerendered wizard at build time — the same reason the
// dashboard layout is force-dynamic.
export const dynamic = "force-dynamic";

export default function SetupLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <>
      <PreservedStateNotice />
      {children}
    </>
  );
}
