import { validImageDigest } from './protocol';

/** The newest published build of the Console image, as gateways would pull it. */
export interface Release { image: string | null; revision: string | null; checkedAt: number | null; error: string | null }
export type UpdateState = 'disabled' | 'unknown' | 'current' | 'available' | 'pending';
type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;

// Multi-platform index first: its digest is what `docker pull <tag>` records and what CI signs.
const MANIFEST_TYPES = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'].join(', ');

/** The 12-hex build revision a gateway reports in its version, as in "2.0.0+sha.1f803d6dcaca". */
export function runningRevision(version: string | null | undefined): string | null {
  return version?.match(/\+sha\.([a-f0-9]{12})$/)?.[1] ?? null;
}
export function revisionOf(image: string): string { return image.split('@sha256:')[1].slice(0, 12); }

/** Asks GHCR which digest a tag points at: one token request and one HEAD request, a few KB,
 * cached so a busy gateway list never hammers the registry. Checks are shared while in flight. */
export class ReleaseCheck {
  private cached: Release;
  private pending: Promise<Release> | null = null;
  constructor(readonly repository: string | null, readonly tag = 'main', private fetcher: Fetch = fetch as unknown as Fetch,
    private ttlMs = 5 * 60000, private now = () => Date.now()) {
    if (repository !== null && !/^ghcr\.io\/[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(repository)) throw new Error('The release repository must be ghcr.io/<owner>/<repo>.');
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) throw new Error('Invalid release tag.');
    this.cached = { image: null, revision: null, checkedAt: null, error: repository ? null : 'No release repository is configured on central.' };
  }
  /** The last known release, without any network request. */
  current(): Release { return this.cached; }
  async latest(force = false): Promise<Release> {
    if (!this.repository) return this.cached;
    if (!force && this.cached.checkedAt !== null && this.now() - this.cached.checkedAt < this.ttlMs) return this.cached;
    this.pending ??= this.lookup().finally(() => { this.pending = null; });
    return this.pending;
  }
  private async lookup(): Promise<Release> {
    const name = this.repository!.slice('ghcr.io/'.length);
    try {
      const signal = AbortSignal.timeout(10000);
      const auth = await this.fetcher(`https://ghcr.io/token?service=ghcr.io&scope=repository:${name}:pull`, { signal });
      if (!auth.ok) throw new Error(`registry token refused (${auth.status})`);
      const token = (await auth.json() as { token?: unknown }).token;
      if (typeof token !== 'string') throw new Error('registry token missing');
      const response = await this.fetcher(`https://ghcr.io/v2/${name}/manifests/${this.tag}`,
        { method: 'HEAD', headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_TYPES }, signal });
      if (!response.ok) throw new Error(response.status === 404 ? `tag ${this.tag} is not published` : `registry answered ${response.status}`);
      const image = `${this.repository}@${response.headers.get('docker-content-digest') ?? ''}`;
      if (!validImageDigest(image)) throw new Error('registry returned no digest');
      this.cached = { image, revision: revisionOf(image), checkedAt: this.now(), error: null };
    } catch (error) {
      // Keep the last good release so buttons keep working through a registry hiccup.
      this.cached = { ...this.cached, checkedAt: this.now(), error: `Could not check for a new build: ${error instanceof Error ? error.message : 'unknown error'}.` };
    }
    return this.cached;
  }
}

/** Whether one gateway can and should take the release. */
export function updateState(health: { version: string; updatesEnabled: boolean } | null, version: string | null,
  updates: Array<{ status: string }>, release: Release): UpdateState {
  if (updates.some(job => ['queued', 'verifying', 'downloading', 'restarting'].includes(job.status))) return 'pending';
  if (!health?.updatesEnabled) return 'disabled';
  const running = runningRevision(health.version ?? version);
  if (!running || !release.revision) return 'unknown';
  return running === release.revision ? 'current' : 'available';
}
