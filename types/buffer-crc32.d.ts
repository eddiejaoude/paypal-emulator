/**
 * `buffer-crc32` ships one `.d.ts` for both builds, and it declares
 * `export = crc32` — correct for `dist/index.cjs`, wrong for
 * `dist/index.mjs`, which really does `export { index as default }`. Under
 * `moduleResolution: "bundler"` TypeScript reads the ESM declaration and
 * refuses the default import that works at runtime (TS1192).
 *
 * So the shape is declared here instead. The package is a test-only
 * dependency: it is the CRC-32 implementation PayPal's own webhook
 * verification sample imports, used verbatim in
 * tests/unit/emulator-cert.test.ts so the emulator's signature is checked by
 * PayPal's code and PayPal's checksum rather than by PayPal Emulator's own.
 */
declare module "buffer-crc32" {
  interface BufferCrc32 {
    (input: string | Buffer, partialCrc?: Buffer | number): Buffer;
    /** The checksum as a signed 32-bit int. */
    signed(input: string | Buffer, partialCrc?: Buffer | number): number;
    /** The checksum as an unsigned 32-bit int — what PayPal's string carries. */
    unsigned(input: string | Buffer, partialCrc?: Buffer | number): number;
  }
  const crc32: BufferCrc32;
  export default crc32;
}
