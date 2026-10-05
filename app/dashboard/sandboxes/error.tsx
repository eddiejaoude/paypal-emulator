"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";

export default function SandboxesError({ retry }: { retry: () => void }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => headingRef.current?.focus(), []);

  return (
    <div className="p-4 sm:p-6 lg:p-8">
      <section
        role="alert"
        className="rounded-lg border border-red-900/50 bg-zinc-900 p-6"
      >
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="text-lg font-semibold text-red-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
        >
          Sandboxes could not load
        </h1>
        <p className="mt-2 text-sm text-zinc-400">
          Studio could not read one or more local sandbox files. Close anything
          using those files, then try again.
        </p>
        <Button className="mt-4" onClick={retry}>
          Try again
        </Button>
      </section>
    </div>
  );
}
