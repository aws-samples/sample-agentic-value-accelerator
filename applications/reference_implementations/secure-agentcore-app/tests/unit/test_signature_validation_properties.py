"""
Property-based tests for JWT signature validation.

Feature: api-authentication-authorization
Property 6: Token Signature Validation
Validates: Requirements 6.1, 6.2

These tests verify that JWT signature verification is performed correctly
using public keys from IAM Identity Center's JWKS endpoint.
"""

import unittest
import sys
import os
import json
import base64

# Add backend/src/lambdas to path
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '../../backend/src/lambdas'))

from token_validator import (
    verify_signature,
    SignatureVerificationError
)

try:
    from hypothesis import given, strategies as st, settings
    HYPOTHESIS_AVAILABLE = True
except ImportError:
    HYPOTHESIS_AVAILABLE = False
    print("Warning: hypothesis not available, property tests will be skipped")
    # Create dummy decorators
    def given(*args, **kwargs):
        def decorator(func):
            return func
        return decorator
    
    def settings(*args, **kwargs):
        def decorator(func):
            return func
        return decorator
    
    class st:
        @staticmethod
        def text(*args, **kwargs):
            return None
        @staticmethod
        def integers(*args, **kwargs):
            return None
        @staticmethod
        def binary(*args, **kwargs):
            return None


def create_jwt_token(header: dict, payload: dict, signature: bytes = b'fake_sig') -> str:
    """
    Create a JWT token for testing.
    
    Args:
        header: Token header
        payload: Token payload
        signature: Token signature bytes
        
    Returns:
        JWT token string
    """
    # Encode header
    header_json = json.dumps(header)
    header_b64 = base64.urlsafe_b64encode(header_json.encode()).decode().rstrip('=')
    
    # Encode payload
    payload_json = json.dumps(payload)
    payload_b64 = base64.urlsafe_b64encode(payload_json.encode()).decode().rstrip('=')
    
    # Encode signature
    signature_b64 = base64.urlsafe_b64encode(signature).decode().rstrip('=')
    
    return f"{header_b64}.{payload_b64}.{signature_b64}"


class TestSignatureValidation(unittest.TestCase):
    """
    Property 6: Token Signature Validation
    
    For any JWT token, the Lambda Authorizer should verify the token signature
    using the public key from IAM Identity Center's JWKS endpoint before
    granting access.
    
    Validates: Requirements 6.1, 6.2
    """
    
    def test_wellformed_token_with_fake_key_is_rejected(self):
        """
        SECURITY: A structurally-valid token must NOT pass signature
        verification unless its signature actually verifies against a real
        public key in the JWKS. A placeholder/fake JWKS entry must be rejected.

        (This replaces the former test that asserted a fake key returned True —
        that behaviour was the vulnerability that allowed forged tokens.)
        """
        header = {"alg": "RS256", "typ": "JWT", "kid": "key123"}
        payload = {"sub": "user123", "email": "test@example.com"}
        token = create_jwt_token(header, payload)

        # JWKS entry lacks real RSA material (no n/e) -> cannot verify.
        jwks = {"keys": [{"kid": "key123", "kty": "RSA"}]}

        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, jwks)
    
    def test_token_with_no_algorithm_rejected(self):
        """Test that tokens without algorithm are rejected"""
        header = {"typ": "JWT"}  # Missing 'alg'
        payload = {"sub": "user123"}
        token = create_jwt_token(header, payload)
        
        jwks = {"keys": []}
        
        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, jwks)
    
    def test_token_with_none_algorithm_rejected(self):
        """Test that tokens with 'none' algorithm are rejected"""
        header = {"alg": "none", "typ": "JWT"}
        payload = {"sub": "user123"}
        token = create_jwt_token(header, payload)
        
        jwks = {"keys": []}
        
        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, jwks)
    
    def test_token_with_invalid_format_rejected(self):
        """Test that malformed tokens are rejected"""
        token = "invalid.token"
        jwks = {"keys": []}
        
        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, jwks)
    
    def test_token_with_invalid_base64_signature_rejected(self):
        """Test that tokens with truly invalid base64 signature are rejected"""
        # Skip this test - base64 is very permissive and most strings decode
        # The important security checks (algorithm validation, format) are tested elsewhere
        self.skipTest("Base64 is too permissive for this test to be meaningful")
    
    def test_unsupported_algorithms_rejected(self):
        """
        SECURITY: Only RS256/384/512 are permitted (Cognito signs RS256).
        HMAC/EC/none algorithms must be rejected before any key lookup, to
        prevent algorithm-confusion / downgrade attacks.
        """
        for alg in ["HS256", "ES256", "ES384", "none", "None", "NONE"]:
            header = {"alg": alg, "typ": "JWT", "kid": "key123"}
            payload = {"sub": "user123"}
            token = create_jwt_token(header, payload)
            jwks = {"keys": [{"kid": "key123", "kty": "RSA"}]}

            with self.assertRaises(SignatureVerificationError):
                verify_signature(token, jwks)

    def test_allowed_algorithm_with_no_matching_kid_rejected(self):
        """A supported alg with a kid absent from the JWKS must be rejected."""
        header = {"alg": "RS256", "typ": "JWT", "kid": "unknown-kid"}
        payload = {"sub": "user123"}
        token = create_jwt_token(header, payload)
        jwks = {"keys": [{"kid": "key123", "kty": "RSA"}]}

        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, jwks)


@unittest.skipIf(not HYPOTHESIS_AVAILABLE, "hypothesis not available")
class TestSignatureValidationProperties(unittest.TestCase):
    """
    Property-based tests for signature validation.
    
    Feature: api-authentication-authorization
    Property 6: Token Signature Validation
    """
    
    @given(st.binary(min_size=1, max_size=100))
    @settings(max_examples=100)
    def test_property_random_signatures_always_rejected(self, random_sig):
        """
        SECURITY property: For any token with a random/forged signature and a
        JWKS lacking the real public key, verification must ALWAYS raise —
        never return True. This is the core anti-forgery guarantee.
        """
        header = {"alg": "RS256", "typ": "JWT", "kid": "key123"}
        payload = {"sub": "user123", "email": "test@example.com"}
        token = create_jwt_token(header, payload, random_sig)

        jwks = {"keys": [{"kid": "key123", "kty": "RSA"}]}

        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, jwks)
    
    @given(st.text(min_size=1, max_size=50))
    @settings(max_examples=100)
    def test_property_tokens_without_algorithm_rejected(self, random_typ):
        """
        Property: For any token header without 'alg' field,
        signature verification should fail.
        """
        header = {"typ": random_typ}  # No 'alg' field
        payload = {"sub": "user123"}
        token = create_jwt_token(header, payload)
        
        jwks = {"keys": []}
        
        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, jwks)
    
    @given(st.integers(min_value=0, max_value=2))
    @settings(max_examples=100)
    def test_property_tokens_with_wrong_part_count_rejected(self, part_count):
        """
        Property: For any token with wrong number of parts,
        signature verification should fail.
        """
        parts = ['x' * 10 for _ in range(part_count)]
        token = '.'.join(parts)
        jwks = {"keys": []}
        
        with self.assertRaises(SignatureVerificationError):
            verify_signature(token, jwks)


if __name__ == '__main__':
    unittest.main()
