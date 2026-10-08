/**
 * The title every wizard step opens with, and where focus goes when the step
 * changes (#844).
 *
 * One step is on screen at a time, so this is the page's `<h1>` (#134). The
 * four steps swap in place inside one card, and the only thing that tells a
 * screen reader the step changed is focus arriving somewhere new: the wizard
 * focuses this heading on every step change (app/setup/page.tsx), which has
 * it read. `tabIndex={-1}` makes it focusable from script without adding a
 * Tab stop. The outline is the one Studio's other script-focused targets
 * draw (app/error.tsx), and like theirs it shows only for keyboard users.
 */
export function StepHeading({
  ref,
  children,
}: {
  ref: React.Ref<HTMLHeadingElement>;
  children: React.ReactNode;
}) {
  return (
    <h1
      ref={ref}
      tabIndex={-1}
      className="text-2xl font-semibold tracking-tight text-zinc-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
    >
      {children}
    </h1>
  );
}
