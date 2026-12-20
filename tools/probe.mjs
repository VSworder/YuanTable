// Run from the project root. No inference, auth checks, user prompts or history reads.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

const targets = [
  ['cc', 'claude.exe', [], ['--print','--resume','--session-id','--output-format','--model','--effort']],
  ['dsh', 'dsh.cmd', [], ['--profile','--resume','--model']],
  ['agy', 'agy.exe', [], ['--print','--conversation','--output-format','--model','--effort','acp']],
  ['codex', 'codex.cmd', ['exec'], ['resume','--json','--sandbox','--model']],
  ['opencode', 'opencode.cmd', ['run'], ['--session','--dir','--format','--model']]
];

function helpOnly(exe, args, home) {
  const env = {};
  for (const name of ['PATH','PATHEXT','SystemRoot','SystemDrive','ComSpec','WINDIR','ProgramFiles']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  for (const name of ['TEMP','TMP','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','XDG_DATA_HOME',
    'XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_STATE_HOME','DSH_HOME','CODEX_HOME','CLAUDE_CONFIG_DIR','GEMINI_CLI_HOME']) {
    env[name] = join(home, name);
    mkdirSync(env[name], {recursive:true});
  }
  const batch = exe.endsWith('.cmd');
  // Batch shims use fixed names and flags. No user-controlled expressions.
  const result = spawnSync(batch ? process.env.ComSpec : exe,
    batch ? ['/d','/s','/c',exe,...args] : args,
    {cwd:home, env, encoding:'utf8', windowsHide:true, timeout:15000,
      stdio:['ignore','pipe','pipe']});
  if (result.error) throw result.error;
  if (result.status !== 0) throw Object.assign(new Error('client exited'),result);
  return (result.stdout + '\n' + result.stderr).trim();
}

const root = resolve('artifacts/tests');
mkdirSync(root, {recursive:true});
for (const [id, name, args, flags] of targets) {
  const home = mkdtempSync(join(root, 'probe-'));
  try {
    const path = process.env.PATH.split(delimiter).map(d=>join(d.replaceAll('"',''),name))
      .find(p => isAbsolute(p) && existsSync(p));
    if (!path) throw new Error('not installed');
    const exe = name.endsWith('.cmd') ? name : path;
    const version = helpOnly(exe, ['--version'],home).match(/\d+\.\d+\.\d+[^\s]*/)?.[0] ?? 'unknown';
    let help = helpOnly(exe, [...args,'--help'],home);
    if (!help && id === 'agy') help = helpOnly(exe, ['help'],home);
    const found = flags.filter(f=>help.includes(f));
    console.log(JSON.stringify({id, version, seen:found, missing:flags.filter(f=>!found.includes(f))}));
    if (!found.length || version === 'unknown') process.exitCode = 1;
  } catch (e) {
    console.error(JSON.stringify({id, error:e.code ?? e.status ?? e.message,
      message:e.stderr?.trim().split('\n')[0]?.slice(0,150)}));
    process.exitCode = 1;
  } finally { rmSync(home, {recursive:true, maxRetries:4, retryDelay:150}); }
}
