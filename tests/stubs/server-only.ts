// Empty stand-in for the "server-only" marker package so server modules can
// be imported by Node-based unit tests. The real package's only behavior is
// to throw when bundled into client code — irrelevant under vitest.
export {};
