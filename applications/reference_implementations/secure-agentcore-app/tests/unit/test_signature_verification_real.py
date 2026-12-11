"""
Real cryptographic signature-verification tests for token_validator.verify_signature.

These tests generate an actual RSA keypair, sign real RS256 JWTs, and assert
that verify_signature:
  * ACCEPTS a token correctly signed by the key published in the JWKS
  * REJECTS a token signed by a different (untrusted) key
  * REJECTS a token whose kid is not in the JWKS
  * REJECTS an 'alg: none' token
  * REJECTS a tampered payload

This is the regression guard for the security fix that replaced the previous
no-op signature check (which returned True for any structurally-valid token).
"""

import json
import os
import sys
import unittest

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives import serialization

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '../../backend/src/lambdas'))

from token_validator import verify_signature, SignatureVerificationError  # noqa: E402


def _jwk_from_public_key(public_key, kid: str) -> dict:
    """Serialize an RSA public key into a JWKS entry."""
    import base64
    numbers = public_key.public_numbers()

    def _b64(n: int) -> str:
        length = (n.bit_length() + 7) // 8
        return base64.urlsafe_b64encode(n.to_bytes(length, "big")).rstrip(b"=").decode()

    return {
        "kty": "RSA",
        "use": "sig",
        "alg": "RS256",
        "kid": kid,
        "n": _b64(numbers.n),
        "e": _b64(numbers.e),
    }


class SignatureVerificationRealTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.priv_pem = cls.key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        cls.kid = "test-key-1"
        cls.jwks = {"keys": [_jwk_from_public_key(cls.key.public_key(), cls.kid)]}

        # A second, untrusted key NOT published in the JWKS.
        cls.attacker_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.attacker_pem = cls.attacker_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )

    def _sign(self, pem, kid, payload=None, alg="RS256"):
        payload = payload or {"sub": "user123", "email": "a@b.com"}
        return jwt.encode(payload, pem, algorithm=alg, headers={"kid": kid})

    def test_accepts_correctly_signed_token(self):
        token = self._sign(self.priv_pem, self.kid)
        self.assertTrue(verify_signature(token, self.jwks))

    def test_rejects_token_signed_by_untrusted_key(self):
        # Signed by attacker key but claims the trusted kid -> must fail.
        token = self._sign(self.attacker_pem, self.kid)
        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, self.jwks)

    def test_rejects_unknown_kid(self):
        token = self._sign(self.priv_pem, "some-other-kid")
        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, self.jwks)

    def test_rejects_alg_none(self):
        # Build an unsigned 'none' token manually.
        import base64
        header = base64.urlsafe_b64encode(
            json.dumps({"alg": "none", "typ": "JWT", "kid": self.kid}).encode()
        ).rstrip(b"=").decode()
        body = base64.urlsafe_b64encode(
            json.dumps({"sub": "user123"}).encode()
        ).rstrip(b"=").decode()
        token = f"{header}.{body}."
        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, self.jwks)

    def test_rejects_tampered_payload(self):
        token = self._sign(self.priv_pem, self.kid, payload={"sub": "user123", "admin": False})
        header_b64, body_b64, sig_b64 = token.split(".")
        import base64
        tampered_body = base64.urlsafe_b64encode(
            json.dumps({"sub": "user123", "admin": True}).encode()
        ).rstrip(b"=").decode()
        tampered = f"{header_b64}.{tampered_body}.{sig_b64}"
        with self.assertRaises(SignatureVerificationError):
            verify_signature(tampered, self.jwks)


if __name__ == "__main__":
    unittest.main()
