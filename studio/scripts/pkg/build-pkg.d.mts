export const PKG_IDENTIFIER: string;
export const INSTALL_LOCATION: string;
export interface PkgOptions {
  root: string;
  scripts: string;
  version: string;
  component: string;
  output: string;
  distribution: string;
}
export function pkgbuildArgs(
  opts: Pick<PkgOptions, 'root' | 'scripts' | 'version' | 'component'>,
): string[];
export function distributionXml(opts: { version: string; component: string }): string;
export function productbuildArgs(
  opts: Pick<PkgOptions, 'distribution' | 'component' | 'output'>,
): string[];
