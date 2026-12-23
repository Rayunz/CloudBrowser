import fs from 'node:fs';
import path from 'node:path';

// Chromium creates a Windows AppContainer profile on the first launch from
// each install path. SHGetFolderPath(CSIDL_LOCAL_APPDATA) needs the actual
// directory under USERPROFILE, even when LOCALAPPDATA is set explicitly.
export function windowsTestEnv(dir, tmp) {
  const local = path.join(dir, 'AppData', 'Local');
  const roaming = path.join(dir, 'AppData', 'Roaming');
  for (const folder of [local, roaming]) fs.mkdirSync(folder, {recursive:true});
  const env = {USERPROFILE:dir, HOME:dir, LOCALAPPDATA:local, APPDATA:roaming, TEMP:tmp, TMP:tmp};
  // Inherit only Windows runtime variables. Do not forward user credentials,
  // API keys or browser profile overrides to test processes.
  for (const key of ['SystemRoot','WINDIR','ComSpec','Path','PATHEXT','ProgramData','ProgramFiles',
                     'ProgramFiles(x86)','ProgramW6432','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS']) {
    if (process.env[key]!==undefined) env[key]=process.env[key];
  }
  return env;
}
