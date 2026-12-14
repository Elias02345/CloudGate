/**
 * The CloudGate release signing key (public half), ed25519
 * fingerprint 873B C0DF 0EF1 2215 C94B  4AE1 A6AF B506 3C4A 1E83.
 *
 * Embedded in the backend, not only shipped in the image at
 * /app/keys/release.pub: a self-update replaces /app/backend but never
 * /app/keys, so an installation that only ever updates in the app would
 * otherwise never learn the key and never enforce signatures.
 * tests/release-key.test.ts keeps this identical to docker/keys/release.pub.
 */
export const RELEASE_PUBLIC_KEY = `-----BEGIN PGP PUBLIC KEY BLOCK-----

mDMEax9vixYJKwYBBAHaRw8BAQdAtVNmXojs+WWjE2p286tKptRBMkhC6Bt9At4H
e4OasRi0MENsb3VkR2F0ZSBSZWxlYXNlIFNpZ25pbmcgZWxpYXMta2FuYWtpZGlz
QGdteC5kZYiQBBMWCgA4FiEEhzvA3w7xIhXJS0rhpq+1BjxKHoMFAmsfb4sCGwMF
CwkIBwIGFQoJCAsCBBYCAwECHgECF4AACgkQpq+1BjxKHoMTNAD+IkKNsZpIUx9m
Y5HdSFsVzY0/NbJ/zL3RPKkYZf/LobMBAI9AO6cXphhZepOcCRJKDujh9NUkz3a2
WCKRkaY305AD
=UCLy
-----END PGP PUBLIC KEY BLOCK-----
`;
