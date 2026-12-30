export declare const WINDOWS_INCREMENTAL_WHITELIST_PREFIXES: readonly string[];

export declare function isWindowsIncrementalWhitelistPath(relPosixPath: string): boolean;

export declare function sha256FileSync(filePath: string): string;

export declare function extractWinBuilderConfigFingerprintInput(yamlText: string): string;

export declare function computeWindowsRuntimeFingerprint(options: {
  unpackedDir: string;
  iconPath?: string;
  builderConfigPath?: string;
  exeName?: string;
}): string;

export declare function collectPatchManifestFiles(stagingDir: string): Array<{
  path: string;
  size: number;
  sha256: string;
}>;
