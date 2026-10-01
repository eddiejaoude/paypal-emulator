/**
 * Every problem a definition parse found, as a list tied to the form it sits
 * in. The parse collects all of them (parseWorkflowDefinition in
 * lib/workflow.ts), so one save names every line to fix rather than one per
 * attempt.
 */
export function DefinitionErrors({ errors }: { errors: string[] }) {
  if (errors.length === 0) return null;
  return (
    <ul
      aria-label="Problems in the definition"
      className="mt-2 list-disc space-y-1 rounded border border-red-800 bg-red-950/50 py-2 pr-3 pl-7 text-xs text-red-400"
    >
      {errors.map((problem, i) => (
        <li key={i}>{problem}</li>
      ))}
    </ul>
  );
}
