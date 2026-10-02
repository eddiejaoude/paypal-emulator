/**
 * `playwright/lib/program` is in the package's `exports` map but ships no
 * declaration. It is the commander program `playwright test` parses its
 * command line with, and tests/unit/e2e-server-selection.test.ts parses the
 * same argv through it to prove e2e/support/server-selection.ts reads a
 * command line the way Playwright does (#539). Only what that test touches
 * is declared, in commander's own names.
 */
declare module "playwright/lib/program" {
  interface CliOption {
    short?: string;
    long?: string;
    /** `<value>` */
    required: boolean;
    /** `[value]` */
    optional: boolean;
    /** `<value...>` */
    variadic: boolean;
    attributeName(): string;
  }
  interface CliCommand {
    name(): string;
    readonly options: readonly CliOption[];
    exitOverride(): CliCommand;
    action(
      handler: (testFilters: string[], opts: { project?: string[] }) => void,
    ): CliCommand;
    setOptionValue(key: string, value: undefined): CliCommand;
  }
  export const program: {
    readonly commands: readonly CliCommand[];
    exitOverride(): unknown;
    parse(argv: readonly string[]): unknown;
  };
}
