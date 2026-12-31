/**
 * The version of this CLI
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Get the CLI's version from its package.json, which is two levels up from
 * both src/lib and dist/lib.
 */
export function getCliVersion(): string {
  const packagePath = path.resolve(__dirname, '../../package.json');
  return JSON.parse(fs.readFileSync(packagePath, 'utf8')).version;
}
