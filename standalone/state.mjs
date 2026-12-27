import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function stateDirectory() {
  return resolve(process.env.AGICONNECTOR_HOME || join(homedir(), '.agiconnector', 'backend'));
}
