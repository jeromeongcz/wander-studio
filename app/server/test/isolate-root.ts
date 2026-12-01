// Import this first in any test that can save AI settings. llm-settings.ts picks its file when it is loaded, so the temporary root
// has to be in the environment before anything else is imported.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'wander-test-root-'));
process.env.WANDER_ROOT = root;
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
