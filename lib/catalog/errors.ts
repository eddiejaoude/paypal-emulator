/** Catalog authoring / validation error, thrown with a fixable message. */
export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogError";
  }
}
