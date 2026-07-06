import crypto from "node:crypto";
import { config } from "../config.js";

// AES-256-GCM encryption for secrets at rest. The 32-byte key is derived from
// config.secretsKey via scrypt. If no key is configured we fall back to an
// insecure dev key so the feature works out of the box (warned once).
const SALT = "pixie-secrets-v1";
let warned = false;

function getKey() {
  let passphrase = config.secretsKey;
  if (!passphrase) {
    if (!warned) {
      console.warn(
        "[secrets] PIXIE_SECRETS_KEY is not set — using an INSECURE default key. " +
          "Set PIXIE_SECRETS_KEY before storing real credentials.",
      );
      warned = true;
    }
    passphrase = "pixie-insecure-dev-key";
  }
  return crypto.scryptSync(passphrase, SALT, 32);
}

/** Encrypt a string → "iv:tag:ciphertext" (all base64). */
export function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString("base64"), tag.toString("base64"), enc.toString("base64")].join(":");
}

/** Decrypt "iv:tag:ciphertext" → string. Throws if tampered or wrong key. */
export function decryptSecret(payload) {
  const [ivB64, tagB64, dataB64] = String(payload).split(":");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("Malformed secret payload");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getKey(),
    Buffer.from(ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  const dec = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]);
  return dec.toString("utf8");
}
