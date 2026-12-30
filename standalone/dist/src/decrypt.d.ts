export declare const TRAE_AUTH_STORAGE_KEY = "iCubeAuthInfo://icube.cloudide";
export type EncryptionType = 'aes' | 'aes-private';
export declare function decryptTraeStorageValue(encoded: string): string;
/**
 * Re-encrypts one `iCubeAuthInfo` value the way Trae itself stores it.
 *
 * Needed only to rewrite the app's own `storage.json` after removing an account:
 * dropping a key from the plaintext JSON is useless unless the result is sealed
 * again with the same scheme, because Trae will fail to decrypt anything else.
 * The format is [6-byte header][32-byte random][AES-128-CBC ciphertext], where
 * the key/IV come from `sha512(sha512(random) || salt)` and the ciphertext holds
 * `sha512(body) || body`. A fresh random is drawn per call, so encrypting the
 * same plaintext twice yields different bytes — exactly like the app.
 *
 * `aes-private` (SALT_C ^ SALT_D) is supported because a value can be read in
 * that shape; the default matches every value observed in shipped storage files.
 */
export declare function encryptTraeStorageValue(plaintext: string, type?: EncryptionType): string;
/** The encryption family of an encoded value, for a byte-faithful rewrite. */
export declare function traeStorageValueType(encoded: string): EncryptionType;
export declare function parseTraeAuthValue(value: string): unknown;
export declare function parseTraeStorageDocument(text: string): unknown;
/**
 * One decoded claim set from a Trae CLI `trae-jwt-token` file.
 *
 * The CLI writes a bare, unencrypted JWT — there is no `iCubeAuthInfo` wrapper
 * and no AES layer, so this deliberately bypasses `parseTraeAuthValue`. Only
 * the claims the credential store needs are read; the signature is not
 * verified because the token is consumed locally and re-validated by the
 * upstream service on every request.
 */
export interface TraeCliTokenClaims {
    /** Token used directly as the `Cloud-IDE-JWT` bearer value. */
    accessToken: string;
    /** `data.user_id`; matches the desktop `userId` for the same account. */
    userId: string;
    /** `exp` as epoch milliseconds, or undefined when absent/unparseable. */
    expiresAtMs?: number;
}
/**
 * Parse the CLI token file. Accepts either the bare JWT itself or a JSON
 * envelope containing one, since the on-disk shape is only verified on macOS
 * and a future CLI revision may wrap it.
 */
export declare function parseTraeCliToken(text: string): TraeCliTokenClaims;
