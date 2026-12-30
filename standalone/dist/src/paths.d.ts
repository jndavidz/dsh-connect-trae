export type TraeEdition = 'cn' | 'sg' | 'solo' | 'solo-sg';
/**
 * Where a local sign-in was persisted. `desktop` candidates hold an Electron
 * `globalStorage/storage.json` whose auth value is encrypted; `cli` candidates
 * hold a bare JWT written by the Trae CLI, which needs no decryption.
 */
export type TraeCredentialSource = 'desktop' | 'cli';
export interface TraeStorageCandidate {
    edition: TraeEdition;
    path: string;
    source: TraeCredentialSource;
}
/** The macOS app-support directory name each edition writes, per edition. */
export declare const APP_NAMES: Readonly<Record<TraeEdition, string>>;
/** Basename of the CLI's persisted bare JWT. */
export declare const TRAE_CLI_TOKEN_FILENAME = "trae-jwt-token";
/**
 * One edition's plausible Windows directory spellings, in probe order.
 *
 * Exported so the identity reader and the credential scanner probe the SAME
 * names: the two resolve different files (the install's `product.json` vs the
 * per-user `storage.json`) but they describe one installation, and a spelling
 * that works for one but not the other is a bug rather than a preference.
 */
export declare function traeWindowsAppNames(edition: TraeEdition): readonly string[];
export declare function traeStorageCandidates(platform?: NodeJS.Platform, home?: string, env?: NodeJS.ProcessEnv): TraeStorageCandidate[];
/**
 * Candidate CLI token paths. Only CN/SOLO editions are targeted here for the
 * same reason the store ignores SG desktop installs, and `.trae-cn` is mapped
 * to `cn` while `.trae` is the CLI's international home and is therefore
 * skipped by the store's edition filter.
 *
 * The CLI home is a dotfile directory directly under `$HOME` on every platform
 * observed so far, but this is only verified on macOS; the Windows and Linux
 * spellings are probed speculatively and a miss is harmless because every
 * candidate is tried in order.
 */
export declare function traeCliCandidates(platform?: NodeJS.Platform, home?: string, env?: NodeJS.ProcessEnv): TraeStorageCandidate[];
