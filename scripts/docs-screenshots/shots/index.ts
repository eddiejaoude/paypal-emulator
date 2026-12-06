import type { Shot } from "../shot";
import * as login from "./login";
import * as money from "./money";
import * as observe from "./observe";
import * as tooling from "./tooling";

const groups = [observe, money, tooling, login];

/**
 * Every docs screenshot, in the order they are captured: all the shots that
 * only read first, then the ones that change data, so a pressed button can
 * only ever show up in the shots after it.
 */
export const SHOTS: readonly Shot[] = [
  ...groups.flatMap((g) => g.read),
  ...groups.flatMap((g) => g.mutating),
];
