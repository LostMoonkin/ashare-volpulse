export declare function buildUpdateManifest(options: {
  tag: string;
  artifactsDir: string;
  runtimeMetaPath: string;
  notes?: string;
  repo?: string;
  publishedAt?: string;
  requireAllAssets?: boolean;
}): {
  schemaVersion: 1;
  version: string;
  tagName: string;
  name: string;
  publishedAt: string;
  notes: string;
  releasePageUrl: string;
  runtimeCompat: {
    electronVersion: string;
    runtimeRevision: number;
    runtimeFingerprint: string;
  };
  assets: Record<
    string,
    {
      name: string;
      relativePath: string;
      size: number;
      sha256: string;
    }
  >;
};

export declare function validateBuiltManifest(manifest: Record<string, unknown>): void;
