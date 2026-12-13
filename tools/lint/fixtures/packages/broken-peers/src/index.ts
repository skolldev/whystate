// Imports an optional peer statically, directly and through a subpath. The type-only import is
// allowed, and is here to catch a lint that stops skipping it.
import { direct } from 'optional-peer';
import { sub } from 'optional-peer/sub';
import type { Allowed } from 'optional-peer';

export const value: Allowed = [direct, sub];
