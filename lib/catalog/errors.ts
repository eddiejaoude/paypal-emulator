import type { StudioMode } from "@/lib/env";

/** Catalog authoring / validation error, thrown with a fixable message. */
export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogError";
  }
}

/**
 * Thrown when apply is asked to target an environment it doesn't support.
 *
 * Lives here rather than next to the apply orchestration so the presentation
 * helpers (lib/catalog/present) can map it without importing the server-only
 * apply module — the CLI's route, the Server Action and the MCP tool all
 * surface the same refusal.
 */
export class CatalogEnvError extends Error {
  constructor(mode: StudioMode) {
    super(
      `Catalog apply supports offline and sandbox. Studio is running in ` +
        `"${mode}" mode; live apply is not enabled (it needs the revision flow ` +
        `and CI safeguards from a later phase).`,
    );
    this.name = "CatalogEnvError";
  }
}
