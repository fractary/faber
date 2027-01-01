/**
 * The version of this SDK
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Get the SDK's version from its package.json, which is one level up from
 * both src/ and dist/.
 */
export function getSdkVersion(): string {
  const packagePath = path.resolve(__dirname, '../package.json');
  const { version } = JSON.parse(fs.readFileSync(packagePath, 'utf-8')) as { version: string };
  return version;
}
