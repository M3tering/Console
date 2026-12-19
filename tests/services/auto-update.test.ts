import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';

// Exercise the real script in a throwaway checkout with a stand-in Docker; never touches host services.
type Site = { root: string; work: string; origin: string; log: string };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });

function makeSite(): Site {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'console-auto-update-')));
  const origin = path.join(root, 'origin.git'), seed = path.join(root, 'seed'), work = path.join(root, 'work');
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(root, 'clone', '--quiet', origin, seed);
  for (const dir of [seed]) { git(dir, 'config', 'user.email', 't@example.test'); git(dir, 'config', 'user.name', 'Test'); }
  fs.copyFileSync('auto-update.sh', path.join(seed, 'auto-update.sh'));
  // The real auto-compose.sh is covered by deployment.test.ts; here only whether and how it is called matters.
  fs.writeFileSync(path.join(seed, 'auto-compose.sh'), 'echo "auto-compose $*" >> "$DEPLOY_LOG"\n[[ "$FAIL_DEPLOY" != true ]]\n');
  fs.writeFileSync(path.join(seed, 'compose.yaml'), 'services: {}\n');
  fs.mkdirSync(path.join(seed, 'src')); fs.writeFileSync(path.join(seed, 'src', 'index.ts'), '// v1\n');
  git(seed, 'add', '.'); git(seed, 'commit', '--quiet', '-m', 'initial'); git(seed, 'push', '--quiet', 'origin', 'main');
  git(root, 'clone', '--quiet', origin, work);
  fs.writeFileSync(path.join(work, '.env'), 'CONSOLE_ROLE=gateway\n');
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/bash
echo "docker $*" >> "$DEPLOY_LOG"
case "$*" in
  'ps -q --filter label=com.docker.compose.service=console') echo other; echo mine ;;
  *working_dir*other) echo /somewhere/else ;;
  *working_dir*mine) echo "$WORK" ;;
  *'com.docker.compose.project"}} mine') echo site ;;
  *'{{.Config.Image}} mine') echo "$REF" ;;
  *'{{.Image}} mine') echo "$RUNNING" ;;
  'pull --quiet '*) [[ "$PULL_FAILS" != true ]] ;;
  'image inspect --format {{.Id}} '*) echo "$LATEST" ;;
esac
`, { mode: 0o755 });
  return { root, work, origin, log: path.join(root, 'calls') };
}

function run(site: Site, env: Record<string, string> = {}) {
  fs.writeFileSync(site.log, '');
  const result = spawnSync('bash', [path.join(site.work, 'auto-update.sh'), ...(env.ARGS ? env.ARGS.split(' ') : [])], {
    cwd: site.root, encoding: 'utf8',
    env: { ...process.env, PATH: path.join(site.root, 'bin') + ':' + process.env.PATH, DEPLOY_LOG: site.log, WORK: site.work,
      REF: 'ghcr.io/fluxion9/console:main', RUNNING: 'sha256:aaaa', LATEST: 'sha256:aaaa', ...env },
  });
  return { ...result, calls: fs.readFileSync(site.log, 'utf8') };
}

function push(site: Site, file: string, content: string) {
  const seed = path.join(site.root, 'seed');
  fs.writeFileSync(path.join(seed, file), content);
  git(seed, 'commit', '--quiet', '-am', `change ${file}`); git(seed, 'push', '--quiet', 'origin', 'main');
}

const withSite = (body: (site: Site) => void) => () => {
  const site = makeSite();
  try { body(site); } finally { fs.rmSync(site.root, { recursive: true, force: true }); }
};

test('an up-to-date Console is left running and only the tag is re-pulled', withSite(site => {
  const first = run(site);
  expect(first.status).toBe(0);
  expect(first.stdout).toContain('Up to date.');
  expect(first.calls).toContain('docker pull --quiet ghcr.io/fluxion9/console:main');
  expect(first.calls).not.toContain('auto-compose');
  expect(run(site).calls).not.toContain('auto-compose');
}));

test('a new image for the running tag is deployed once, for this project only', withSite(site => {
  run(site);
  const update = run(site, { LATEST: 'sha256:bbbbbbbbbbbbbbbbbbbb' });
  expect(update.status).toBe(0);
  expect(update.stdout).toContain('New image for ghcr.io/fluxion9/console:main');
  expect(update.calls).toContain('auto-compose --project-name site');
  // Next check: the new image is now running, so nothing happens.
  const after = run(site, { RUNNING: 'sha256:bbbbbbbbbbbbbbbbbbbb', LATEST: 'sha256:bbbbbbbbbbbbbbbbbbbb' });
  expect(after.stdout).toContain('Up to date.');
  expect(after.calls).not.toContain('auto-compose');
}));

test('a build that fails to deploy is not retried until a newer one appears', withSite(site => {
  run(site);
  const failed = run(site, { LATEST: 'sha256:bad', FAIL_DEPLOY: 'true' });
  expect(failed.status).toBe(1);
  expect(failed.stderr).toContain('Update failed');
  const again = run(site, { LATEST: 'sha256:bad' });
  expect(again.status).toBe(0);
  expect(again.calls).not.toContain('auto-compose');
  expect(again.stdout).toContain('failed to deploy before');
  expect(run(site, { LATEST: 'sha256:fixed' }).calls).toContain('auto-compose --project-name site');
}));

test('code is fast-forwarded; only deployment changes restart the Console', withSite(site => {
  run(site);
  push(site, 'src/index.ts', '// v2\n');
  const code = run(site);
  expect(code.stdout).toContain('Code updated');
  expect(fs.readFileSync(path.join(site.work, 'src', 'index.ts'), 'utf8')).toBe('// v2\n');
  expect(code.calls).not.toContain('auto-compose');
  push(site, 'compose.yaml', 'services: {console: {}}\n');
  const deploy = run(site);
  expect(deploy.calls).toContain('auto-compose --project-name site');
  expect(run(site).calls).not.toContain('auto-compose');
}));

test('local commits are never overwritten', withSite(site => {
  run(site);
  git(site.work, 'config', 'user.email', 't@example.test'); git(site.work, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(site.work, 'src', 'index.ts'), '// local\n'); git(site.work, 'commit', '--quiet', '-am', 'local');
  push(site, 'src/index.ts', '// upstream\n');
  const result = run(site);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('cannot be fast-forwarded');
  expect(fs.readFileSync(path.join(site.work, 'src', 'index.ts'), 'utf8')).toBe('// local\n');
}));

test('a Console pinned to a digest keeps its image', withSite(site => {
  const result = run(site, { REF: 'ghcr.io/fluxion9/console@sha256:' + 'a'.repeat(64), LATEST: 'sha256:other' });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('is pinned to');
  expect(result.calls).not.toContain('docker pull');
  expect(result.calls).not.toContain('auto-compose');
}));

test('an unreachable registry is retried later without redeploying', withSite(site => {
  run(site);
  const result = run(site, { PULL_FAILS: 'true', LATEST: 'sha256:never-read' });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Could not check');
  expect(result.calls).not.toContain('auto-compose');
}));

test('no Console from this folder means nothing is changed', withSite(site => {
  const result = run(site, { WORK: '/not/this/checkout' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('No running Console from this folder');
  expect(result.calls).not.toMatch(/pull|auto-compose/);
}));

test('the install interval is validated before anything is written', withSite(site => {
  const result = run(site, { ARGS: '--install --interval every-day', AUTO_UPDATE_SYSTEMD_DIR: path.join(site.root, 'units') });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('The interval must look like');
  expect(fs.existsSync(path.join(site.root, 'units'))).toBe(false);
}));
