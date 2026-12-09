// `node --test` opens its TAP destination file before it runs anything, and
// `.test-data/` is gitignored, so a fresh clone has no such directory. Create it
// before the runner starts, rather than failing with ENOENT after the build.
import { mkdirSync } from 'node:fs';

mkdirSync('.test-data', { recursive: true });