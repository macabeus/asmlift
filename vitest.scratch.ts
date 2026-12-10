// Every test file's temp directories go with it: a test makes them with `scratchDir` (or a compile
// under test makes them), and this removes whatever the file still holds once its last test has run.
// A vitest worker is torn down without the process `exit` that removes them in a normal run.
import { afterAll } from 'vitest';

import { releaseAllScratch } from './packages/cli/src/scratch';

afterAll(releaseAllScratch);
