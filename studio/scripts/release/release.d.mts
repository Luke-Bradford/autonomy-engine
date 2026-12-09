export function renderNotes(subjects: string[]): string;
export function subjectsSince(
  previousTag: string | null,
  git?: (args: string[]) => string,
): string[];
export function releaseUrl(opts: {
  repo: string;
  tag: string;
  version: string;
  arch: string;
}): string;
export function sha256File(path: string): string;
export interface ReleaseManifestInput {
  version: string;
  commit: string;
  arch: string;
  builtAt: string;
  sha256: string;
  url: string;
  notes: string;
}
export function buildReleaseManifest(input: ReleaseManifestInput): ReleaseManifestInput;
export interface BundleInput {
  outDir: string;
  nodeBinary: string;
  packageJson: string;
  manifestFile: string;
  deployDir: string;
  distDir: string;
  drizzleDir: string;
  webDir: string;
  updaterDir: string;
}
export function assembleBundle(input: BundleInput): void;
export function packBundle(dir: string, outFile: string): void;
